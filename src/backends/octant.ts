// `octant` backend: glyph fitting runs on the GPU inside the page (src/sdk/octant.ts); the host receives one
// (glyph index, fg, bg) triple per cell and only diff-encodes it. Glyph index i -> GLYPHS[i] (index 0 = space;
// 0..255 octant patterns, 256.. the extra sprite glyphs of glyph-table.ts).
import type { DisplayCaps } from "../caps";
import { MAX_FRAME_PIXELS } from "../protocol";
import { SAMPLE_GRIDS, type SampleGrid } from "../sdk/octant";
import { CellEncoder } from "./cells";
import { GLYPH_TABLE } from "./glyph-table";
import { nativeEncoder } from "./native";
import type { Backend, BackendOutput, GridSpec } from "./types";

const enc = new TextEncoder();
export const GLYPH_CHARS: readonly string[] = GLYPH_TABLE;
const GLYPHS: Uint8Array[] = GLYPH_CHARS.map((c) => enc.encode(c));
// Flat glyph bytes for the hot loop: glyph i is GLYPH_BYTES[GLYPH_OFF[i] .. GLYPH_OFF[i] + GLYPH_LEN[i]).
const GLYPH_COUNT = GLYPHS.length;
const GLYPH_OFF = new Uint32Array(GLYPHS.length), GLYPH_LEN = new Uint8Array(GLYPHS.length);
const GLYPH_BYTES = new Uint8Array(GLYPHS.reduce((n, g) => n + g.length, 0) + 4); // padded for native four-byte loads
GLYPHS.reduce((o, g, i) => { GLYPH_OFF[i] = o; GLYPH_LEN[i] = g.length; GLYPH_BYTES.set(g, o); return o + g.length; }, 0);
const ESC = 0x1b, LB = 0x5b, SEMI = 0x3b, M = 0x6d;

/** Writes the decimal digits of n (0 <= n < 100000) at out[o]; returns the new offset. */
function num(out: Uint8Array, o: number, n: number): number {
  if (n >= 100) {
    if (n >= 10000) out[o++] = 48 + ((n / 10000) | 0);
    if (n >= 1000) out[o++] = 48 + (((n / 1000) | 0) % 10);
    out[o++] = 48 + (((n / 100) | 0) % 10);
    out[o++] = 48 + (((n / 10) | 0) % 10);
  } else if (n >= 10) out[o++] = 48 + ((n / 10) | 0);
  out[o++] = 48 + (n % 10);
  return o;
}
/** Writes "R;G;B" of a 0xRRGGBB colour. */
function rgb(out: Uint8Array, o: number, c: number): number {
  o = byte(out, o, c >>> 16); out[o++] = SEMI;
  o = byte(out, o, (c >>> 8) & 255); out[o++] = SEMI;
  return byte(out, o, c & 255);
}
/** Would adding colour (r, g, b) keep the box [r0..r1] x [g0..g1] x [b0..b1] within `span` per channel? */
function boxFits(r0: number, r1: number, g0: number, g1: number, b0: number, b1: number, r: number, g: number, b: number, span: number): boolean {
  return (r1 > r ? r1 : r) - (r0 < r ? r0 : r) <= span && (g1 > g ? g1 : g) - (g0 < g ? g0 : g) <= span
    && (b1 > b ? b1 : b) - (b0 < b ? b0 : b) <= span;
}
// Decimal digits of 0..255: DIG[v * 4] = length, then the ASCII digits.
const DIG = new Uint8Array(256 * 4);
for (let v = 0; v < 256; v++) { const t = String(v); DIG[v * 4] = t.length; for (let k = 0; k < t.length; k++) DIG[v * 4 + 1 + k] = t.charCodeAt(k); }
function byte(out: Uint8Array, o: number, v: number): number {
  const k = v * 4, len = DIG[k];
  out[o++] = DIG[k + 1];
  if (len > 1) out[o++] = DIG[k + 2];
  if (len > 2) out[o++] = DIG[k + 3];
  return o;
}
/** Every channel of a and b (0xRRGGBB) within tol. */
function near(a: number, b: number, tol: number): boolean {
  const dr = (a >>> 16) - (b >>> 16), dg = ((a >>> 8) & 255) - ((b >>> 8) & 255), db = (a & 255) - (b & 255);
  return dr <= tol && dr >= -tol && dg <= tol && dg >= -tol && db <= tol && db >= -tol;
}


// ------------------------------------------------------------------------------------- truecolor fast path
// Truecolor + full glyph tier. The C encoder in native/encode.c combines both passes at zero tolerance.
// These JS passes are the reference implementation and fallback when a compiler is unavailable.
// 1. Decide. Skip cells whose display is within `tol` of this frame (same pattern, colours within tol). The rest are
//    written in raster order and the terminal's pen carries over between them, so their colours are planned as runs:
//    a run is a stretch of written cells sharing one fg (or one bg) pen colour, extended while the colours in it fit a
//    box of 2*tol per channel, and drawn in the box centre, so every cell stays within tol of its own colour. An
//    octant pattern p in F on B looks the same as ~p in B on F (both are in the table): each cell takes the
//    orientation that extends the open runs best.
// 2. Emit: cursor moves (CUP on a new row, CUF across skipped cells), an SGR only where a cell's run is not the
//    pen's, the glyph; the display record (pattern in the fitter's orientation, fg, bg) is updated as written.

/** Display record and per-frame scratch of the truecolor path. */
interface EncState {
  pat: Uint16Array; col: Int32Array; // shown per cell: pattern (fitter orientation), fg and bg 0xRRGGBB
  uIdx: Int32Array; uRow: Int32Array; uGlyph: Uint16Array; uF: Int32Array; uB: Int32Array; uFlip: Uint8Array; // written cells
  runCol: Int32Array; // colour of each run
}
function encState(cells: number): EncState {
  return {
    pat: new Uint16Array(cells), col: new Int32Array(cells * 2), uIdx: new Int32Array(cells), uRow: new Int32Array(cells),
    uGlyph: new Uint16Array(cells), uF: new Int32Array(cells), uB: new Int32Array(cells), uFlip: new Uint8Array(cells),
    runCol: new Int32Array(cells * 2),
  };
}

/** Pass 1; returns the number of cells to write. rawSkip: skip cells whose fitter output (2 words) equals prevRaw's. */
function decidePass(px: Uint8Array, w32: Int32Array, prevRaw: Int32Array, rawSkip: boolean, valid: boolean,
  rows: number, cols: number, width: number, tol: number, st: EncState): number {
  const span = 2 * tol, pat = st.pat, col = st.col, runCol = st.runCol;
  const uIdx = st.uIdx, uRow = st.uRow, uGlyph = st.uGlyph, uF = st.uF, uB = st.uB, uFlip = st.uFlip;
  // Only the open fg run and the open bg run ever grow: their boxes live in locals; a closed run keeps its centre.
  let n = 0, runs = 0, fRun = -1, bRun = -1;
  let fR0 = 0, fR1 = 0, fG0 = 0, fG1 = 0, fB0 = 0, fB1 = 0, bR0 = 0, bR1 = 0, bG0 = 0, bG1 = 0, bB0 = 0, bB1 = 0;
  for (let r = 0; r < rows; r++) {
    const row = (rows - 1 - r) * width * 4; // cell rows arrive bottom-up
    for (let c = 0; c < cols; c++) {
      const pf = row + c * 8, wf = pf >> 2;
      if (rawSkip && w32[wf] === prevRaw[wf] && w32[wf + 1] === prevRaw[wf + 1]) continue;
      const p = px[pf + 3] | (px[pf + 7] << 8);
      const Fr = px[pf], Fg = px[pf + 1], Fb = px[pf + 2], Br = px[pf + 4], Bg = px[pf + 5], Bb = px[pf + 6];
      const F = (Fr << 16) | (Fg << 8) | Fb, B = (Br << 16) | (Bg << 8) | Bb;
      const i = r * cols + c;
      if (valid && pat[i] === p && near(B, col[i * 2 + 1], tol) && (p === 0 || near(F, col[i * 2], tol))) continue;
      const space = p === 0; // needs only its background (flipped: a full block, only its foreground)
      // does each needed colour extend the open fg / bg run? canonical (fg F, bg B) or flipped (fg B, bg F)
      let fExt = space || (fRun >= 0 && boxFits(fR0, fR1, fG0, fG1, fB0, fB1, Fr, Fg, Fb, span));
      let bExt = bRun >= 0 && boxFits(bR0, bR1, bG0, bG1, bB0, bB1, Br, Bg, Bb, span), flip = false;
      // The same eight dots can take fewer UTF-8 bytes with the pens swapped.
      const shorter = tol === 0 && p < 256 && GLYPH_LEN[p ^ 255] < GLYPH_LEN[p];
      if (p < 256 && (shorter || !(fExt && bExt))) {
        const xF = fRun >= 0 && boxFits(fR0, fR1, fG0, fG1, fB0, fB1, Br, Bg, Bb, span);
        const xB = space || (bRun >= 0 && boxFits(bR0, bR1, bG0, bG1, bB0, bB1, Fr, Fg, Fb, span));
        const swap = Number(xF) + Number(xB), keep = Number(fExt) + Number(bExt);
        if (swap > keep || (swap === keep && shorter)) {
          // Ten adjacent spaces cost less than ten full blocks even
          // with a new background SGR. Mirror encode_exact's cutoff.
          let k = 1;
          if (space && tol === 0) {
            for (; k < 10 && c + k < cols; k++) {
              const j = pf + 8 * k;
              if (px[j + 3] || px[j + 7] || px[j + 4] !== Br || px[j + 5] !== Bg || px[j + 6] !== Bb ||
                  (valid && !pat[i + k] && col[2 * (i + k) + 1] === B)) break;
            }
          }
          if (k < 10) { flip = true; fExt = xF; bExt = xB; }
        }
      }
      const useF = flip || !space, useB = !flip || !space;
      if (useF) {
        const cr = flip ? Br : Fr, cg = flip ? Bg : Fg, cb = flip ? Bb : Fb;
        if (fExt) {
          if (cr < fR0) fR0 = cr; else if (cr > fR1) fR1 = cr;
          if (cg < fG0) fG0 = cg; else if (cg > fG1) fG1 = cg;
          if (cb < fB0) fB0 = cb; else if (cb > fB1) fB1 = cb;
        } else {
          if (fRun >= 0) runCol[fRun] = (((fR0 + fR1) >> 1) << 16) | (((fG0 + fG1) >> 1) << 8) | ((fB0 + fB1) >> 1);
          fRun = runs++; fR0 = fR1 = cr; fG0 = fG1 = cg; fB0 = fB1 = cb;
        }
      }
      if (useB) {
        const cr = flip ? Fr : Br, cg = flip ? Fg : Bg, cb = flip ? Fb : Bb;
        if (bExt) {
          if (cr < bR0) bR0 = cr; else if (cr > bR1) bR1 = cr;
          if (cg < bG0) bG0 = cg; else if (cg > bG1) bG1 = cg;
          if (cb < bB0) bB0 = cb; else if (cb > bB1) bB1 = cb;
        } else {
          if (bRun >= 0) runCol[bRun] = (((bR0 + bR1) >> 1) << 16) | (((bG0 + bG1) >> 1) << 8) | ((bB0 + bB1) >> 1);
          bRun = runs++; bR0 = bR1 = cr; bG0 = bG1 = cg; bB0 = bB1 = cb;
        }
      }
      uIdx[n] = i; uRow[n] = r; uGlyph[n] = flip ? p ^ 255 : p; uF[n] = useF ? fRun : -1; uB[n] = useB ? bRun : -1; uFlip[n] = flip ? 1 : 0;
      n++;
    }
  }
  if (fRun >= 0) runCol[fRun] = (((fR0 + fR1) >> 1) << 16) | (((fG0 + fG1) >> 1) << 8) | ((fB0 + fB1) >> 1);
  if (bRun >= 0) runCol[bRun] = (((bR0 + bR1) >> 1) << 16) | (((bG0 + bG1) >> 1) << 8) | ((bB0 + bB1) >> 1);
  return n;
}

/** Pass 2; returns the number of bytes written to `out`. top/left: 1-based screen position of the grid. */
function emitPass(out: Uint8Array, n: number, cols: number, top: number, left: number, st: EncState): number {
  const pat = st.pat, col = st.col, runCol = st.runCol;
  const uIdx = st.uIdx, uRow = st.uRow, uGlyph = st.uGlyph, uF = st.uF, uB = st.uB, uFlip = st.uFlip;
  let o = 0, curR = -1, curC = -1, penF = -1, penB = -1; // pen = run ids (unknown at frame start)
  for (let u = 0; u < n; u++) {
    const i = uIdx[u], r = uRow[u], c = i - r * cols, glyph = uGlyph[u], fu = uF[u], bu = uB[u];
    if (curR !== r) {
      out[o++] = ESC; out[o++] = LB; o = num(out, o, top + r); out[o++] = SEMI; o = num(out, o, left + c); out[o++] = 0x48;
    } else if (curC !== c) {
      out[o++] = ESC; out[o++] = LB; if (c - curC > 1) o = num(out, o, c - curC); out[o++] = 0x43;
    }
    const needF = fu >= 0 && fu !== penF, needB = bu >= 0 && bu !== penB;
    if (needF || needB) {
      out[o++] = ESC; out[o++] = LB;
      if (needF) { out[o++] = 51; out[o++] = 56; out[o++] = SEMI; out[o++] = 50; out[o++] = SEMI; o = rgb(out, o, runCol[fu]); penF = fu; }
      if (needF && needB) out[o++] = SEMI;
      if (needB) { out[o++] = 52; out[o++] = 56; out[o++] = SEMI; out[o++] = 50; out[o++] = SEMI; o = rgb(out, o, runCol[bu]); penB = bu; }
      out[o++] = M;
    }
    for (let j = GLYPH_OFF[glyph], e = j + GLYPH_LEN[glyph]; j < e; j++) out[o++] = GLYPH_BYTES[j];
    // display record in the fitter's orientation: pattern p, fg = colour drawn where p is set, bg = elsewhere
    if (uFlip[u]) { pat[i] = glyph ^ 255; col[i * 2] = bu >= 0 ? runCol[bu] : 0; col[i * 2 + 1] = runCol[fu]; }
    else { pat[i] = glyph; col[i * 2] = fu >= 0 ? runCol[fu] : 0; col[i * 2 + 1] = runCol[bu]; }
    curR = r; curC = c + 1;
  }
  return o;
}

export type Sampling = "auto" | SampleGrid;
/** auto sampling: cells narrower than this many device pixels (octant dots under 4 px) use the "dots" grid. */
const DOTS_BELOW_PX = 8;
/** auto sample-px on the dots grid: render each dot at up to its device-pixel size (supersampled when dots are big)
 *  while the whole raster stays within this many pixels: rendering + copying the raster is most of the GPU time
 *  (Iris Xe: ~10 ms at 1.2 MP, ~30 ms at 4.6 MP for the courtyard scene). */
const DOTS_RASTER_BUDGET = 2_000_000;

export class OctantBackend implements Backend {
  readonly name = "octant";
  readonly pageMode = "octant" as const;
  private cellPx: { w: number; h: number } | null = null;
  /** samplePx: rendered pixels per sample edge (the page averages samplePx^2 pixels into each sample); 0 = auto.
   *  sampling: fitter sample grid; auto = "dots" for small terminal cells, else "fine". */
  constructor(private samplePxOpt = 1, private tolerance = 0, readonly simplicity = 0.0004, readonly hysteresis = 0.0008,
    private sampling: Sampling = "auto") {}

  setCellPx(px: { w: number; h: number } | null) { this.cellPx = px; }
  get sampleGrid(): SampleGrid {
    if (this.sampling !== "auto") return this.sampling;
    return this.cellPx && this.cellPx.w < DOTS_BELOW_PX ? "dots" : "fine";
  }
  private samplePx(grid?: { cols: number; rows: number }): number {
    if (this.samplePxOpt > 0) return this.samplePxOpt;
    if (this.sampleGrid !== "dots" || !this.cellPx) return 1;
    let s = Math.max(1, Math.floor(Math.min(this.cellPx.w / 2, this.cellPx.h / 4)));
    if (grid) while (s > 1 && grid.cols * grid.rows * 8 * s * s > DOTS_RASTER_BUDGET) s--;
    return s;
  }
  private lastRaster = { w: 4, h: 8 };
  cellRaster(grid?: { cols: number; rows: number }) {
    const g = SAMPLE_GRIDS[this.sampleGrid], s = this.samplePx(grid ?? this.grid ?? undefined);
    return (this.lastRaster = { w: g.sx * s, h: g.sy * s });
  }
  get description() { const r = this.lastRaster; return `octant (GPU Oklab fit, ${this.sampleGrid} grid, ${r.w}x${r.h} px/cell)`; }

  private grid: GridSpec | null = null;
  private st: EncState = encState(0);
  private shown = new Uint8Array(0);
  private changed = new Uint8Array(0);
  private updates = new Int32Array(0);
  private colors = new Int32Array(0);
  private wasNative = false;
  private prevRaw = new Int32Array(0); // last frame's fitter output, for the raw fast skip
  private prevTol = 0;
  private aligned = new Uint8Array(0);
  private valid = false;
  private out = new Uint8Array(0);
  /** Any display other than truecolor + the full glyph tier goes through the generic tier encoder (cells.ts). */
  private tiered: CellEncoder | null = null;

  setDisplay(d: DisplayCaps) {
    this.tiered = d.color === "truecolor" && d.glyphs === "octant" ? null : new CellEncoder(d, this.tolerance);
    if (this.grid) { this.tiered?.reset(this.grid); this.valid = false; }
  }
  setTolerance(t: number) { this.tolerance = t; if (this.tiered) this.tiered.tolerance = t; }
  /** Eval only: the cells as the terminal displays them at the current tier (see CellEncoder.displayedCells). */
  displayedCells(d: DisplayCaps): Uint8Array | null { return this.tiered?.displayedCells(d) ?? null; }

  async init() {}
  async reset(grid: GridSpec) {
    const { cols, rows, top, left } = grid;
    const cells = cols * rows;
    if (![cols, rows, top, left].every(Number.isSafeInteger) || cols <= 0 || rows <= 0 || top < 0 || left < 0 ||
        cols + left > 65535 || rows + top > 65535 || cells > MAX_FRAME_PIXELS / 2) throw new Error("invalid octant grid");
    this.grid = { ...grid };
    this.tiered?.reset(this.grid);
    // Worst case per cell: CUP (14), combined SGR (36) and UTF-8 glyph (4).
    this.valid = false;
    this.out = new Uint8Array(cells * 54 + 4);
  }
  async dispose() {}

  async render(px: Uint8Array, width: number, height: number): Promise<BackendOutput> {
    const g = this.grid!;
    if (width !== g.cols * 2 || height !== g.rows) throw new Error(`octant frame ${width}x${height} does not match grid`);
    if (px.length !== width * height * 4) throw new Error("octant frame length mismatch");
    const t0 = performance.now();
    const nat = !this.tiered && this.useNative ? nativeEncoder() : null;
    if (this.wasNative !== !!nat) this.valid = false;
    this.wasNative = !!nat;
    if (nat) {
      const cells = g.cols * g.rows, tol = Math.min(255, Math.max(0, Math.round(this.tolerance)));
      if (this.shown.length !== px.length) {
        this.shown = new Uint8Array(px.length);
        this.changed = new Uint8Array(Math.ceil(cells / 8));
      }
      if (tol && this.updates.length !== cells * 4) {
        this.updates = new Int32Array(cells * 4);
        this.colors = new Int32Array(cells * 2);
      }
      const size = nat.encode_octants(px, this.shown, this.changed, this.valid ? 1 : 0, g.rows, g.cols, g.top + 1,
        g.left + 1, tol, this.out, GLYPH_OFF, GLYPH_LEN, GLYPH_BYTES, GLYPH_COUNT,
        tol ? this.updates : null, tol ? this.colors : null);
      if (size < 0) throw new Error("glyph index out of range");
      this.valid = true;
      return { ansi: this.out.subarray(0, size), renderMs: performance.now() - t0, encodeMs: 0 };
    }
    for (let k = 3, e = px.length; k < e; k += 8) if ((px[k] | (px[k + 4] << 8)) >= GLYPH_COUNT) throw new Error(`glyph index out of range`);
    if (this.tiered) {
      const te = this.tiered;
      te.begin();
      for (let r = 0; r < g.rows; r++) {
        const row = (g.rows - 1 - r) * width * 4;
        for (let c = 0; c < g.cols; c++) {
          const pf = row + c * 8, pb = pf + 4;
          te.cell(r, c, px[pf + 3] | (px[pb + 3] << 8), px[pf], px[pf + 1], px[pf + 2], px[pb], px[pb + 1], px[pb + 2]);
        }
      }
      return { ansi: te.finish(), renderMs: performance.now() - t0, encodeMs: 0 };
    }
    return { ansi: this.encodeTruecolor(px, width), renderMs: performance.now() - t0, encodeMs: 0 };
  }

  /** Use the native passes when they can be built (tools/encoder_check.ts --compare turns this off for one encoder). */
  useNative = true;

  private encodeTruecolor(pixels: Uint8Array, width: number): Uint8Array {
    const g = this.grid!, tol = Math.min(255, Math.max(0, Math.round(this.tolerance))), valid = this.valid;
    if (this.st.pat.length !== g.cols * g.rows) this.st = encState(g.cols * g.rows);
    let px = pixels;
    // The raw fast skip compares 32-bit words: needs a 4-byte aligned view (frames arrive at a 48-byte offset).
    if (px.byteOffset & 3) { if (this.aligned.length !== px.length) this.aligned = new Uint8Array(px.length); this.aligned.set(px); px = this.aligned; }
    const w32 = new Int32Array(px.buffer, px.byteOffset, px.length >> 2); // signed: JSC keeps Uint32 above 2^31 as doubles
    if (this.prevRaw.length !== w32.length) this.prevRaw = new Int32Array(w32.length);
    // A cell whose fitter output is bit-identical to last frame's is still shown within tol of it, unless the
    // tolerance has dropped since (rate control refining a picture it drew coarser).
    const n = decidePass(px, w32, this.prevRaw, valid && tol >= this.prevTol, valid, g.rows, g.cols, width, tol, this.st);
    this.prevRaw.set(w32);
    this.prevTol = tol;
    const o = emitPass(this.out, n, g.cols, g.top + 1, g.left + 1, this.st);
    this.valid = true;
    return this.out.subarray(0, o);
  }
}
