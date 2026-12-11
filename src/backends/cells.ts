// Display-tier cell encoder: turns (glyph index, fg, bg) cells into ANSI for any colour tier and glyph tier.
//
// Glyph indices: 0..255 = 2x4 octant bit patterns (bit i = row * 2 + col, row 0 on top), 256.. = the extra sprite
// glyphs of glyph-table.ts / glyph-masks.ts (fractional coverage). The truecolor + full-tier combination keeps its
// dedicated fast path in octant.ts; everything else comes here:
//   glyphs  octant   everything: Unicode 16 octants + all extras (Ghostty/Kitty draw them as sprites)
//           legacy13 Unicode 13 Legacy Computing: wedges, stripes, thirds, U+1FB82.. quarter blocks + quadrant tier
//           quadrant U+2580-259F block elements (quadrants, ▂▆, eighths ▁▃▅▇▏▎▍▋▊▉) + box lines ─│
//           halfblock ▀▄▌▐█ + ─│ (CP437 / WGL4 / Linux console font)
//           ascii    7-bit only: coloured spaces; luminance ramp when monochrome
//   colours truecolor | 256 (38;5;n) | 16 (3x/4x/9x/10x, or bold-bright on the Linux console) | 8 | mono
// A pattern p and ~p are the same partition with fg/bg swapped: the GPU gate allows a partition when either is in
// the tier, and the encoder flips to the one that has a character. ◢◣ (U+25E2/3) are full tier only: fonts draw them
// as small em-box triangles (IoU 0.25-0.33 with the cell-filling shape, or missing; see the doctor swatch).
// The diff state lives in output space (glyph, palette index), so unchanged palette colours cost 0 bytes.
import type { ColorTier, DisplayCaps, GlyphTier } from "../caps";
import { linToSrgb8, oklab, oklabL, PairDither, Quantizer, SRGB_TO_LIN, xterm256, type RGB } from "../palette";
import { EXTRA_COUNT, EXTRA_MASKS } from "../sdk/glyph-masks";
import { GLYPH_TABLE } from "./glyph-table";
import type { GridSpec } from "./types";

const enc = new TextEncoder();
const DIGITS: Uint8Array[] = Array.from({ length: 1000 }, (_, i) => enc.encode(String(i)));
const coord = (n: number) => DIGITS[n] ?? enc.encode(String(n));

export const QUADRANTS = [0x05, 0x0a, 0x50, 0xa0]; // TL, TR, BL, BR as 2x4 sub-cell masks
export const MONO_RAMP = " .:-=+*#%@";
export const GLYPH_COUNT = 256 + EXTRA_COUNT;

/** 2x4 patterns each glyph tier can display directly (has a character for). */
export function tierPatterns(t: GlyphTier): number[] {
  if (t === "octant") return Array.from({ length: 256 }, (_, i) => i);
  if (t === "ascii") return [0x00];
  if (t === "halfblock") return [0x00, 0x0f, 0xf0, 0xff, 0x55, 0xaa]; // space ▀ ▄ █ ▌ ▐
  const quad = Array.from({ length: 16 }, (_, q) => QUADRANTS.reduce((m, b, i) => (q >> i) & 1 ? m | b : m, 0));
  quad.push(0xc0, 0xfc); // ▂ ▆ (U+2582/2586: lower one / three quarters)
  if (t === "quadrant") return quad;
  return [...quad, 0x03, 0x3f, 0x14, 0x28]; // legacy13: U+1FB82, U+1FB85, U+1FBE6, U+1FBE7
}

/** Extra sprite glyphs (index 256 + g) each tier can display. */
export function tierExtras(t: GlyphTier): number[] {
  const out: number[] = [];
  for (let g = 0; g < EXTRA_COUNT; g++) {
    const cp = GLYPH_TABLE[256 + g].codePointAt(0)!;
    const box = cp === 0x2500 || cp === 0x2502; // ─ │: CP437 / WGL4
    const bmpBlock = cp >= 0x2580 && cp <= 0x259f; // eighths
    const u13 = cp >= 0x1fb00 && cp <= 0x1fbff; // Legacy Computing: thirds, wedges, stripes
    const ok = t === "octant" ? true
      : t === "legacy13" ? box || bmpBlock || u13
      : t === "quadrant" ? box || bmpBlock
      : t === "halfblock" ? box : false;
    if (ok) out.push(256 + g);
  }
  return out;
}

/**
 * Allowed-glyph table for the GPU FIT pass: 16-bit words over every glyph index (GLYPH_MASK_WORDS in
 * src/sdk/octant.ts). For patterns, bit p means "p or ~p is displayable" (the fit searches p = 1..127 only).
 */
export function glyphMask(t: GlyphTier): number[] {
  const words = new Array((GLYPH_COUNT + 15) >> 4).fill(0);
  const pats = new Set(tierPatterns(t));
  for (let p = 0; p < 256; p++) if (pats.has(p) || pats.has(~p & 0xff)) words[p >> 4] |= 1 << (p & 15);
  for (const i of tierExtras(t)) words[i >> 4] |= 1 << (i & 15);
  return words;
}

/** Coverage of each 2x4 sub-cell by every glyph index (patterns: 0/1; extras: mean of their sample masks). */
const SUB_COVER = (() => {
  const cov = new Float32Array(GLYPH_COUNT * 8);
  for (let p = 0; p < 256; p++) for (let i = 0; i < 8; i++) cov[p * 8 + i] = (p >> i) & 1;
  for (let g = 0; g < EXTRA_COUNT; g++) for (let i = 0; i < 8; i++) {
    const sy = (i >> 1) * 2, sx = (i & 1) * 2; // samples are 4 x 8 per cell, sub-cells 2 x 2 samples
    let a = 0;
    for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) a += EXTRA_MASKS[g * 32 + (sy + y) * 4 + sx + x];
    cov[(256 + g) * 8 + i] = a / 4;
  }
  return cov;
})();
/** Nearest 2x4 pattern to a glyph's coverage (sub-cells covered at least half). */
function coverPattern(i: number): number {
  let p = 0;
  for (let k = 0; k < 8; k++) if (SUB_COVER[i * 8 + k] >= 0.5) p |= 1 << k;
  return p;
}

const popcount = (x: number) => { let n = 0; for (; x; x &= x - 1) n++; return n; };

/** Nearest displayable pattern for every 2x4 pattern (Hamming distance; colours are re-averaged by remix()). */
function projection(t: GlyphTier): Uint8Array {
  const allowed = tierPatterns(t);
  const proj = new Uint8Array(256);
  for (let p = 0; p < 256; p++) {
    let best = 0, bestD = 99;
    for (const q of allowed) { const d = popcount(p ^ q); if (d < bestD) { bestD = d; best = q; } }
    proj[p] = best;
  }
  return proj;
}

// 4x4 Bayer matrix (0..15) for ordered dithering of sub-cells / cells.
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

interface ColorCodes { fg: Uint8Array[]; bg: Uint8Array[] } // SGR parameter bytes per palette entry

/** Palette entries the encoder may use for fg and bg in a tier, plus their SGR parameters. */
function paletteFor(color: ColorTier, d: DisplayCaps) {
  const fgIdx: number[] = [], bgIdx: number[] = [];
  if (color === "256") {
    for (let i = d.paletteSource === "osc4" ? 0 : 16; i < 256; i++) { fgIdx.push(i); bgIdx.push(i); }
  } else if (color === "16") {
    for (let i = 0; i < 16; i++) { fgIdx.push(i); if (!d.boldBright || i < 8) bgIdx.push(i); }
  } else if (color === "8") {
    for (let i = 0; i < 8; i++) { fgIdx.push(i); bgIdx.push(i); }
  }
  const rgbOf = (i: number): RGB => (color === "256" ? xterm256(i, d.palette16) : d.palette16[i]);
  const codes: ColorCodes = { fg: [], bg: [] };
  for (let i = 0; i < 256; i++) {
    let f = "", b = "";
    if (color === "256") { f = `38;5;${i}`; b = `48;5;${i}`; }
    else if (i < 8) { f = d.boldBright ? `22;3${i}` : `3${i}`; b = `4${i}`; }
    else if (i < 16) { f = d.boldBright ? `1;3${i - 8}` : `9${i - 8}`; b = `10${i - 8}`; }
    codes.fg.push(enc.encode(f)); codes.bg.push(enc.encode(b));
  }
  return { fg: new Quantizer(fgIdx, fgIdx.map(rgbOf)), bg: new Quantizer(bgIdx, bgIdx.map(rgbOf)), codes, rgbOf };
}

export class CellEncoder {
  readonly color: ColorTier;
  readonly glyphs: GlyphTier;
  private chars: Uint8Array[] = []; // per glyph index (displayable ones), or per ramp level in ascii-mono
  private isPat = new Uint8Array(GLYPH_COUNT); // glyph index directly displayable
  private proj: Uint8Array;
  /** Dither patterns snap to half cells (▀▄▌▐ exist in every block tier): finer 2x4 Bayer patterns read as
   *  false edges and cost structure (16 colours, octant: SSIM 0.72 -> 0.15 with sub-cell dither). */
  private ditherProj: Uint8Array;
  private pal: ReturnType<typeof paletteFor> | null = null;
  /** Ordered dithering between palette pairs (palette tiers only, fg and bg palettes identical). */
  private dither: PairDither | null = null;
  private bgAllowed = new Uint8Array(256).fill(0);
  private bgFallback = new Int16Array(256);
  private swapHelps = false; // fg and bg palettes differ: trying the complement may fit better
  private inkLight = true; // mono: the terminal's default foreground is lighter than its background
  private grid: GridSpec | null = null;
  private srcPat = new Uint16Array(0);
  private src = new Uint8Array(0); // fg rgb, bg rgb per cell, as last accepted
  private outCh = new Int16Array(0);
  private outFg = new Int32Array(0);
  private outBg = new Int32Array(0);
  private valid = false;
  private out = new Uint8Array(0);
  private o = 0;
  private curR = -1; private curC = -1; private curFg = -1; private curBg = -1;
  private lab = [0, 0, 0];

  constructor(d: DisplayCaps, public tolerance = 0) {
    this.color = d.color;
    this.glyphs = d.glyphs;
    this.proj = projection(d.glyphs);
    this.ditherProj = projection(d.glyphs === "ascii" ? "ascii" : "halfblock");
    if (d.glyphs === "ascii" && d.color === "mono") {
      this.chars = [...MONO_RAMP].map((c) => enc.encode(c));
    } else {
      for (const p of [...tierPatterns(d.glyphs), ...tierExtras(d.glyphs)]) { this.isPat[p] = 1; this.chars[p] = enc.encode(GLYPH_TABLE[p]); }
    }
    if (d.color !== "truecolor" && d.color !== "mono") {
      this.pal = paletteFor(d.color, d);
      this.swapHelps = this.pal.fg.indices.length !== this.pal.bg.indices.length;
      // Measured (tools/eval/tiers.ts, 3 sequences): dithering helps the halfblock tier on every metric (16 colours,
      // Linux console: SSIM 0.719 -> 0.722, edge F1 0.472 -> 0.489, blurred dE 0.084 -> 0.072) but costs structure
      // where the fit has finer glyphs (16 colours, octant: SSIM 0.725 -> 0.657), so it is opt-in there.
      const want = d.dither ?? ((d.color === "16" || d.color === "8") && d.glyphs === "halfblock");
      if (want) this.dither = new PairDither(this.pal.fg);
      if (this.swapHelps) { // bg palette is a subset (Linux console): where each fg-only colour falls back to
        const pf = this.pal.fg, pb = this.pal.bg;
        for (const i of pf.indices) { const c = this.pal.rgbOf(i); this.bgFallback[i] = pb.indices[pb.nearest(c[0], c[1], c[2])]; }
        for (const i of pb.indices) this.bgAllowed[i] = 1;
      }
    }
    this.inkLight = oklabL(...d.defaultFg) >= oklabL(...d.defaultBg);
  }

  reset(grid: GridSpec) {
    this.grid = grid;
    const n = grid.rows * grid.cols;
    this.srcPat = new Uint16Array(n);
    this.src = new Uint8Array(n * 6);
    this.outCh = new Int16Array(n);
    this.outFg = new Int32Array(n);
    this.outBg = new Int32Array(n);
    this.valid = false;
    this.out = new Uint8Array(n * 54); // CUP + combined 24-bit SGR + UTF-8 glyph
  }

  begin() { this.o = 0; this.curR = this.curC = this.curFg = this.curBg = -1; }

  finish(): Uint8Array {
    this.valid = true;
    return this.out.subarray(0, this.o);
  }

  /** Cell (r, c): pattern p (bit set = fg), fg/bg sRGB. */
  cell(r: number, c: number, p: number, fr: number, fgc: number, fb: number, br: number, bgc: number, bb: number) {
    const g = this.grid!, i = r * g.cols + c, k = i * 6, s = this.src, tol = this.tolerance;
    if (this.valid && this.srcPat[i] === p &&
      Math.abs(br - s[k + 3]) <= tol && Math.abs(bgc - s[k + 4]) <= tol && Math.abs(bb - s[k + 5]) <= tol &&
      (p === 0 || (Math.abs(fr - s[k]) <= tol && Math.abs(fgc - s[k + 1]) <= tol && Math.abs(fb - s[k + 2]) <= tol))) return;
    this.srcPat[i] = p;
    s[k] = fr; s[k + 1] = fgc; s[k + 2] = fb; s[k + 3] = br; s[k + 4] = bgc; s[k + 5] = bb;

    let ch: number, fg: number, bg: number;
    if (this.color === "mono") {
      ch = this.monoGlyph(r, c, p, fr, fgc, fb, br, bgc, bb);
      fg = bg = 0;
    } else {
      // Glyph tier: project onto the tier's patterns, re-averaging colours when coverage changes.
      let q = p >= 256 ? (this.isPat[p] ? p : this.proj[coverPattern(p)]) : this.proj[p];
      let on: RGB = [fr, fgc, fb], off: RGB = [br, bgc, bb];
      if (q !== p) [on, off] = remix(p, q, on, off);
      if (q === 0xff) { q = 0; off = on; }
      if (this.dither) {
        [q, fg, bg] = this.dithered(r, c, q, on, off);
        if (this.swapHelps && !this.bgAllowed[bg]) { // a bright colour landed on the bg side
          if (q === 0 && this.isPat[0xff]) { q = 0xff; fg = bg; bg = 0; }
          else if (q !== 0 && q < 256 && this.bgAllowed[fg]) { q = ~q & 0xff; const t = fg; fg = bg; bg = t; }
          else bg = this.bgFallback[bg];
        }
      } else if (this.pal) {
        const pf = this.pal.fg, pb = this.pal.bg;
        let fi = pf.nearest(on[0], on[1], on[2]), bi = pb.nearest(off[0], off[1], off[2]);
        if (this.swapHelps && q !== 0 && q < 256) {
          // Same partition with roles swapped: lets a bright colour that only exists as fg take either side.
          const fi2 = pf.nearest(off[0], off[1], off[2]), bi2 = pb.nearest(on[0], on[1], on[2]);
          const n = popcount(q);
          const e1 = n * this.dist(on, pf, fi) + (8 - n) * this.dist(off, pb, bi);
          const e2 = n * this.dist(on, pb, bi2) + (8 - n) * this.dist(off, pf, fi2);
          if (e2 < e1) { q = ~q & 0xff; fi = fi2; bi = bi2; }
        }
        fg = pf.indices[fi]; bg = pb.indices[bi];
        if (fg === bg) q = 0;
      } else {
        fg = (on[0] << 16) | (on[1] << 8) | on[2];
        bg = (off[0] << 16) | (off[1] << 8) | off[2];
        if (fg === bg) q = 0;
      }
      if (q < 256 && !this.isPat[q]) { q = ~q & 0xff; const t = fg; fg = bg; bg = t; }
      ch = q;
      if (ch === 0) fg = -1;
    }
    if (this.valid && this.outCh[i] === ch && this.outBg[i] === bg && (ch === 0 || this.outFg[i] === fg)) return;
    this.outCh[i] = ch; this.outFg[i] = fg; this.outBg[i] = bg;
    this.emit(r, c, ch, fg, bg);
  }

  /**
   * Ordered dithering at the finest level the cell allows. Flat cells, and cells whose two colours dither
   * between the same palette pair, choose each 2x4 sub-cell from a Bayer threshold (then snap to the glyph
   * tier); edge cells keep their partition and dither each side at cell level.
   */
  private dithered(r: number, c: number, q: number, on: RGB, off: RGB): [number, number, number] {
    const dq = this.dither!, idx = this.pal!.fg.indices;
    const p0 = dq.pair(off[0], off[1], off[2]);
    let A = p0 & 255, B = (p0 >> 8) & 255, t0 = (p0 >> 16) / 255, t1 = t0;
    let sameSide = q === 0;
    if (!sameSide && q >= 256) { // extra glyph: keep it, dither each side at cell level
      const p1 = dq.pair(on[0], on[1], on[2]), T = (BAYER4[(r & 3) * 4 + (c & 3)] + 0.5) / 16;
      const fgi = idx[(p1 >> 16) / 255 > T ? (p1 >> 8) & 255 : p1 & 255], bgi = idx[t0 > T ? B : A];
      return fgi === bgi ? [0, -1, bgi] : [q, fgi, bgi];
    }
    if (!sameSide) {
      const p1 = dq.pair(on[0], on[1], on[2]);
      const A1 = p1 & 255, B1 = (p1 >> 8) & 255, u = (p1 >> 16) / 255;
      if (A1 === A && B1 === B) { t1 = u; sameSide = true; }
      else if (A1 === B && B1 === A) { t1 = 1 - u; sameSide = true; }
      else if (t0 === 0 && (A1 === A || B1 === A)) { t1 = A1 === A ? u : 1 - u; if (A1 === A) B = B1; else B = A1; sameSide = true; }
      else {
        const T = (BAYER4[(r & 3) * 4 + (c & 3)] + 0.5) / 16;
        const fgi = idx[u > T ? B1 : A1], bgi = idx[t0 > T ? B : A];
        return fgi === bgi ? [0, -1, bgi] : [q, fgi, bgi];
      }
    }
    if (this.glyphs === "ascii") { // one colour per cell: cell-level threshold on the mean ratio
      const n = popcount(q), t = (n * t1 + (8 - n) * t0) / 8;
      return [0, -1, idx[t > (BAYER4[(r & 3) * 4 + (c & 3)] + 0.5) / 16 ? B : A]];
    }
    let bits = 0;
    for (let i = 0; i < 8; i++) {
      const x = c * 2 + (i & 1), y = r * 4 + (i >> 1);
      if (((q >> i) & 1 ? t1 : t0) > (BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16) bits |= 1 << i;
    }
    const m = this.ditherProj[bits];
    if (m === 0) return [0, -1, idx[A]];
    if (m === 0xff) return [0, -1, idx[B]];
    return [m, idx[B], idx[A]];
  }

  private dist(c: RGB, q: Quantizer, pos: number): number {
    oklab(c[0], c[1], c[2], this.lab);
    const j = pos * 3, l = q.lab;
    return Math.hypot(l[j] - this.lab[0], l[j + 1] - this.lab[1], l[j + 2] - this.lab[2]);
  }

  /** Monochrome: ordered-dither the sub-cell lightness to 1 bit, or pick a density character (ASCII). */
  private monoGlyph(r: number, c: number, p: number, fr: number, fgc: number, fb: number, br: number, bgc: number, bb: number): number {
    let lOn = oklabL(fr, fgc, fb), lOff = oklabL(br, bgc, bb);
    if (!this.inkLight) { lOn = 1 - lOn; lOff = 1 - lOff; }
    if (this.glyphs === "ascii") {
      let n = 0;
      for (let k = 0; k < 8; k++) n += SUB_COVER[p * 8 + k];
      const l = (n * lOn + (8 - n) * lOff) / 8;
      const levels = MONO_RAMP.length - 1;
      const t = (BAYER4[(r & 3) * 4 + (c & 3)] + 0.5) / 16;
      return Math.max(0, Math.min(levels, Math.floor(l * levels + t)));
    }
    let bits = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 2; sx++) {
      const b = sy * 2 + sx, m = SUB_COVER[p * 8 + b];
      const l = m * lOn + (1 - m) * lOff;
      const x = c * 2 + sx, y = r * 4 + sy;
      if (l > (BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16) bits |= 1 << b;
    }
    return this.proj[bits];
  }

  private put(b: Uint8Array) { this.out.set(b, this.o); this.o += b.length; }

  private emit(r: number, c: number, ch: number, fg: number, bg: number) {
    const g = this.grid!, out = this.out;
    if (this.curR !== r || this.curC !== c) {
      if (this.curR === r && c > this.curC) { // CUF is shorter than CUP within a row
        out[this.o++] = 0x1b; out[this.o++] = 0x5b; if (c - this.curC > 1) this.put(coord(c - this.curC)); out[this.o++] = 0x43;
      } else {
        out[this.o++] = 0x1b; out[this.o++] = 0x5b; this.put(coord(g.top + r + 1)); out[this.o++] = 0x3b; this.put(coord(g.left + c + 1)); out[this.o++] = 0x48;
      }
    }
    if (this.color !== "mono") {
      const needFg = ch !== 0 && fg !== this.curFg, needBg = bg !== this.curBg;
      if (needFg || needBg) {
        out[this.o++] = 0x1b; out[this.o++] = 0x5b;
        if (needFg) { this.sgrColor(fg, true); this.curFg = fg; }
        if (needFg && needBg) out[this.o++] = 0x3b;
        if (needBg) { this.sgrColor(bg, false); this.curBg = bg; }
        out[this.o++] = 0x6d;
      }
    }
    this.put(this.chars[ch]);
    this.curR = r; this.curC = c + 1;
  }

  private sgrColor(v: number, fg: boolean) {
    if (this.pal) { this.put(fg ? this.pal.codes.fg[v] : this.pal.codes.bg[v]); return; }
    const out = this.out;
    out[this.o++] = fg ? 0x33 : 0x34; out[this.o++] = 0x38; out[this.o++] = 0x3b; out[this.o++] = 0x32; out[this.o++] = 0x3b; // 38;2; / 48;2;
    this.put(DIGITS[(v >> 16) & 255]); out[this.o++] = 0x3b; this.put(DIGITS[(v >> 8) & 255]); out[this.o++] = 0x3b; this.put(DIGITS[v & 255]);
  }

  /** What the terminal shows for a palette index or packed RGB (for reconstructions / metrics). */
  rgbOf(v: number): RGB {
    if (this.pal) return this.pal.rgbOf(v);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  /**
   * What the terminal shows, in the GPU cell format ((2*cols) x rows RGBA8, bottom-up; even px = fg rgb + pattern
   * low byte, odd px = bg rgb + high byte), using the palette's real colours: lets the eval score each tier.
   * Monochrome uses the terminal's default fg/bg; ASCII ramp characters become flat cells at their ink coverage.
   */
  displayedCells(d: DisplayCaps): Uint8Array {
    const g = this.grid!, out = new Uint8Array(g.cols * 2 * g.rows * 4);
    for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
      const i = r * g.cols + c, o = ((g.rows - 1 - r) * g.cols * 2 + c * 2) * 4;
      let p = this.outCh[i], fg: RGB, bg: RGB;
      if (this.color === "mono") {
        [fg, bg] = [d.defaultFg, d.defaultBg];
        if (this.glyphs === "ascii") { // ramp level -> coverage, as seen from a distance
          const t = p / (MONO_RAMP.length - 1) * 0.6;
          bg = [0, 1, 2].map((j) => linToSrgb8(SRGB_TO_LIN[d.defaultBg[j]] * (1 - t) + SRGB_TO_LIN[d.defaultFg[j]] * t)) as RGB;
          p = 0;
        }
      } else {
        bg = this.rgbOf(this.outBg[i]);
        fg = p === 0 ? bg : this.rgbOf(this.outFg[i]);
      }
      out.set([fg[0], fg[1], fg[2], p & 255, bg[0], bg[1], bg[2], p >> 8], o);
    }
    return out;
  }
}

/** Re-average a 2-colour cell (glyph p, fractional coverage) onto pattern q (linear light): (on, off) for q. */
function remix(p: number, q: number, on: RGB, off: RGB): [RGB, RGB] {
  const a = [0, 0, 0], b = [0, 0, 0];
  let na = 0, nb = 0;
  for (let i = 0; i < 8; i++) {
    const m = SUB_COVER[p * 8 + i];
    const dst = (q >> i) & 1 ? a : b;
    for (let j = 0; j < 3; j++) dst[j] += m * SRGB_TO_LIN[on[j]] + (1 - m) * SRGB_TO_LIN[off[j]];
    if ((q >> i) & 1) na++; else nb++;
  }
  const toRgb = (v: number[], n: number): RGB => n ? [linToSrgb8(v[0] / n), linToSrgb8(v[1] / n), linToSrgb8(v[2] / n)] : [0, 0, 0];
  const A = toRgb(a, na), B = toRgb(b, nb);
  return [na ? A : B, nb ? B : A];
}

/** SGR parameters for a UI colour (HUD) in the given tier, without the CSI/`m`. */
export function uiColor(d: DisplayCaps, rgb: RGB, fg: boolean): string {
  if (d.color === "truecolor") return `${fg ? 38 : 48};2;${rgb.join(";")}`;
  if (d.color === "mono") return fg ? "" : "7";
  const pal = paletteFor(d.color, d);
  const q = fg ? pal.fg : pal.bg;
  const v = q.indices[q.nearest(rgb[0], rgb[1], rgb[2])];
  return new TextDecoder().decode(fg ? pal.codes.fg[v] : pal.codes.bg[v]);
}
