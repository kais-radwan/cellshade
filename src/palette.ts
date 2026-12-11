// Terminal colour palettes and nearest-colour mapping in Oklab, for terminals without 24-bit colour.
//
// xterm 256: 16 theme colours + 6x6x6 cube (16..231) + 24 greys (232..255). The 16 theme colours vary per
// terminal, so they are only used when the terminal told us their values (OSC 4); otherwise 256-colour mode
// maps to 16..255, whose values are fixed by convention. 16/8-colour modes map to the theme colours, read via
// OSC 4 when the terminal answers, else the xterm defaults (or VGA for the Linux console).

export type RGB = [number, number, number];

export const XTERM16: RGB[] = [
  [0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0], [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229],
  [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0], [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];
/** Linux console (drivers/tty/vt default_red/grn/blu). */
export const VGA16: RGB[] = [
  [0, 0, 0], [170, 0, 0], [0, 170, 0], [170, 85, 0], [0, 0, 170], [170, 0, 170], [0, 170, 170], [170, 170, 170],
  [85, 85, 85], [255, 85, 85], [85, 255, 85], [255, 255, 85], [85, 85, 255], [255, 85, 255], [85, 255, 255], [255, 255, 255],
];

const CUBE = [0, 95, 135, 175, 215, 255];
export function xterm256(i: number, base16: RGB[] = XTERM16): RGB {
  if (i < 16) return base16[i];
  if (i < 232) { const k = i - 16; return [CUBE[Math.floor(k / 36)], CUBE[Math.floor(k / 6) % 6], CUBE[k % 6]]; }
  const v = 8 + 10 * (i - 232);
  return [v, v, v];
}

// ------------------------------------------------------------------------------------------------ Oklab
export const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
const LIN_TO_SRGB = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) { const c = i / 4096; LIN_TO_SRGB[i] = Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)); }
export function linToSrgb8(c: number): number { return LIN_TO_SRGB[Math.max(0, Math.min(4096, Math.round(c * 4096)))]; }

export function oklab(r: number, g: number, b: number, out: number[] | Float32Array = [0, 0, 0]) {
  const R = SRGB_TO_LIN[r], G = SRGB_TO_LIN[g], B = SRGB_TO_LIN[b];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  out[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return out;
}
/** Oklab lightness only (cheaper; used by the monochrome path). */
export function oklabL(r: number, g: number, b: number): number {
  const R = SRGB_TO_LIN[r], G = SRGB_TO_LIN[g], B = SRGB_TO_LIN[b];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
}

/**
 * Nearest palette entry in Oklab for any sRGB colour. Lazily filled lookup table on 6 bits per channel
 * (262 144 buckets, each computed once on first use), so steady-state mapping is one array read.
 */
export class Quantizer {
  readonly lab: Float32Array; // candidate Oklab, 3 per entry
  private lut = new Int16Array(1 << 18).fill(-1);
  constructor(readonly indices: number[], readonly rgb: RGB[]) {
    this.lab = new Float32Array(indices.length * 3);
    const t = [0, 0, 0];
    rgb.forEach((c, i) => { oklab(c[0], c[1], c[2], t); this.lab.set(t, i * 3); });
  }
  /** Position in `indices` of the nearest entry. */
  nearest(r: number, g: number, b: number): number {
    const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    let v = this.lut[k];
    if (v >= 0) return v;
    const [L, A, B] = oklab((r & 0xfc) | 2, (g & 0xfc) | 2, (b & 0xfc) | 2);
    let best = 0, bestD = Infinity;
    const lab = this.lab;
    for (let i = 0, j = 0; i < this.indices.length; i++, j += 3) {
      const dl = lab[j] - L, da = lab[j + 1] - A, db = lab[j + 2] - B;
      const d = dl * dl + da * da + db * db;
      if (d < bestD) { bestD = d; best = i; }
    }
    this.lut[k] = best;
    return best;
  }
}

/** Linear-light sRGB -> Oklab (for mixes of palette colours, which the eye averages in linear light). */
function linOklab(R: number, G: number, B: number, out: number[]) {
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  out[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

/**
 * Palette-aware ordered dithering support: for any colour, the palette pair (A, B) and ratio t such that a
 * fine pattern of (1 - t) A + t B (mixed in linear light, as the eye does) best reproduces it. The cost adds the
 * pattern's own variance, w * t(1 - t) |A - B|^2, so far-apart pairs (visible noise) only win when they must.
 * Results are cached per 6-bit bucket, like Quantizer. Returned positions index `q.indices`.
 */
export class PairDither {
  private lut = new Int32Array(1 << 18).fill(-1);
  private lin: Float32Array;
  constructor(readonly q: Quantizer, private weight = 0.35, private nearA = 4, private nearB = 24) {
    this.lin = new Float32Array(q.rgb.length * 3);
    q.rgb.forEach((c, i) => { this.lin[i * 3] = SRGB_TO_LIN[c[0]]; this.lin[i * 3 + 1] = SRGB_TO_LIN[c[1]]; this.lin[i * 3 + 2] = SRGB_TO_LIN[c[2]]; });
  }
  /** Packed: A | B << 8 | round(255 t) << 16 (positions in q.indices). */
  pair(r: number, g: number, b: number): number {
    const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    const v = this.lut[k];
    if (v >= 0) return v;
    const R = (r & 0xfc) | 2, G = (g & 0xfc) | 2, B = (b & 0xfc) | 2;
    const c = oklab(R, G, B);
    const cl = [SRGB_TO_LIN[R], SRGB_TO_LIN[G], SRGB_TO_LIN[B]];
    const lab = this.q.lab, n = this.q.indices.length, lin = this.lin;
    const d = new Float32Array(n);
    for (let i = 0; i < n; i++) d[i] = (lab[i * 3] - c[0]) ** 2 + (lab[i * 3 + 1] - c[1]) ** 2 + (lab[i * 3 + 2] - c[2]) ** 2;
    const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => d[x] - d[y]);
    let best = order[0] | (order[0] << 8), bestE = d[order[0]];
    const m = [0, 0, 0];
    for (const a of order.slice(0, this.nearA)) for (const bb of order.slice(0, this.nearB)) {
      if (a === bb) continue;
      // t: least squares projection of c onto the segment a -> b in linear light
      let num = 0, den = 0;
      for (let j = 0; j < 3; j++) { const e = lin[bb * 3 + j] - lin[a * 3 + j]; num += (cl[j] - lin[a * 3 + j]) * e; den += e * e; }
      const t = den > 0 ? Math.min(1, Math.max(0, num / den)) : 0;
      if (t <= 0 || t >= 1) continue; // degenerates to a single colour, already covered by the nearest
      linOklab(lin[a * 3] + t * (lin[bb * 3] - lin[a * 3]), lin[a * 3 + 1] + t * (lin[bb * 3 + 1] - lin[a * 3 + 1]), lin[a * 3 + 2] + t * (lin[bb * 3 + 2] - lin[a * 3 + 2]), m);
      const ab = (lab[a * 3] - lab[bb * 3]) ** 2 + (lab[a * 3 + 1] - lab[bb * 3 + 1]) ** 2 + (lab[a * 3 + 2] - lab[bb * 3 + 2]) ** 2;
      const e = (m[0] - c[0]) ** 2 + (m[1] - c[1]) ** 2 + (m[2] - c[2]) ** 2 + this.weight * t * (1 - t) * ab;
      if (e < bestE) { bestE = e; best = a | (bb << 8) | (Math.round(t * 255) << 16); }
    }
    this.lut[k] = best;
    return best;
  }
}
