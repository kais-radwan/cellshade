// GPU glyph fitting for the `octant` backend, run inside the page after the application's final render.
//
// Two passes with a fixed interface between them, so sampling and glyph search can evolve independently:
//
//   1. PREFILTER  final texture or framebuffer copy (cols*cellW x rows*cellH, sRGB bytes)
//                 -> sample grid (cols*SX x rows*SY, half float): one Oklab value per sample, SX x SY per cell.
//                 REDUCE = Oklab box mean + L range of each sample's source block, then
//                 SHARPEN = clamped unsharp mask on L; channels weighted by FIT_W (L above a,b).
//                 At one pixel per dot, FIT can do SHARPEN locally without another full-size texture.
//   2. FIT        sample grid -> (2*cols) x rows RGBA8 cell grid:
//                 even pixel = fg sRGB + glyph index low byte, odd pixel = bg sRGB + glyph index high byte.
//                 Today: exact Oklab least squares over all 128 partitions of the 2x4 octant sub-cells
//                 (index = 2x4 bit pattern) plus the extra sprite glyphs of glyph-masks.ts (index 256 + g, fractional
//                 coverage), simplicity penalty, hysteresis against the previous output, then a moment-preserving
//                 fg/bg contrast stretch; colours leave Oklab after dividing out FIT_W.
//                 Runs once per cell (cols x rows, two colour attachments); a trivial pass then interleaves them into
//                 the readback layout above.
//
// Rows stay bottom-up throughout (GL convention): cell row r from the top is output row rows-1-r. Inside a cell,
// sample row 0 is the TOP row; helpers below hide the flip.
import * as THREE from "three";
import { CHANGES_FRAG, type ChangedTiles } from "./changes";
import { EXTRA_CONSTS, EXTRA_COUNT, EXTRA_MASKS, EXTRA_SAMPLES_X, EXTRA_SAMPLES_Y } from "./glyph-masks";

export const SAMPLES_X = 4;
export const SAMPLES_Y = 8;
/** Sample grid per cell. "fine": SAMPLES_X x SAMPLES_Y, octant sub-cells are 2x2 samples, the extra sprite glyphs are
 *  searched (their masks exist only at this resolution). "dots": 2x4, one sample per octant sub-cell, octants only:
 *  for small terminal cells, where the extras cannot be drawn distinctly and the fit is most of the GPU time. */
export type SampleGrid = "fine" | "dots";
export const SAMPLE_GRIDS: Record<SampleGrid, { sx: number; sy: number; extras: boolean }> = {
  fine: { sx: SAMPLES_X, sy: SAMPLES_Y, extras: true },
  dots: { sx: 2, sy: 4, extras: false },
};
if (EXTRA_SAMPLES_X !== SAMPLES_X || EXTRA_SAMPLES_Y !== SAMPLES_Y) {
  throw new Error(`glyph-masks.ts was generated for ${EXTRA_SAMPLES_X}x${EXTRA_SAMPLES_Y} samples: rerun tools/glyphs/build.py`);
}

const COLOR_GLSL = /* glsl */ `
vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toSrgb(vec3 c) { c = clamp(c, 0.0, 1.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
vec3 linToOklab(vec3 c) {
  vec3 lms = vec3(
    0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b,
    0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b,
    0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b);
  lms = pow(max(lms, 0.0), vec3(1.0 / 3.0));
  return vec3(
    0.2104542553 * lms.x + 0.7936177850 * lms.y - 0.0040720468 * lms.z,
    1.9779984951 * lms.x - 2.4285922050 * lms.y + 0.4505937099 * lms.z,
    0.0259040371 * lms.x + 0.7827717662 * lms.y - 0.8086757660 * lms.z);
}
vec3 oklabToLin(vec3 c) {
  vec3 lms = vec3(
    c.x + 0.3963377774 * c.y + 0.2158037573 * c.z,
    c.x - 0.1055613458 * c.y - 0.0638541728 * c.z,
    c.x - 0.0894841775 * c.y - 1.2914855480 * c.z);
  lms = lms * lms * lms;
  return vec3(
     4.0767416621 * lms.x - 3.3077115913 * lms.y + 0.2309699292 * lms.z,
    -1.2684380046 * lms.x + 2.6097574011 * lms.y - 0.3413193965 * lms.z,
    -0.0041960863 * lms.x - 0.7034186147 * lms.y + 1.7076147010 * lms.z);
}`;

// ---------------------------------------------------------------------------------------------- pass 1
/** Signal-path tuning (defaults chosen on the eval set; tools/eval/run.ts --fx overrides them for experiments). */
export interface SignalOptions {
  /** Unsharp amount on Oklab L (sample minus a Gaussian of its surroundings), clamped to the local pixel L range. */
  sharpen?: number;
  /** Gaussian sigma of the unsharp mask, in samples. */
  sharpSigma?: number;
  /** Weight of Oklab a,b relative to L in the fit's squared error (lightness detail counts more than chroma). */
  chromaW?: number;
  /** 0..1: share of a cell's sample variance its fg/bg pair is stretched to keep (moment-preserving contrast). */
  contrast?: number;
  /** Cap on that stretch factor. */
  contrastMax?: number;
}
const SIGNAL_DEFAULTS: Required<SignalOptions> = { sharpen: 0.3, sharpSigma: 1, chromaW: 0.5, contrast: 0.5, contrastMax: 1.5 };
const glf = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x));
const fitWeights = (o: Required<SignalOptions>) => `const vec3 FIT_W = vec3(1.0, ${glf(o.chromaW)}, ${glf(o.chromaW)});`;

// 1a. REDUCE, per sample: the Oklab mean of its source block (a perceptual-space box keeps thin dark/bright detail
//     that a linear-light mean washes out) and the L range of the block's pixels. Each source pixel is read once.
// One pixel per sample is the common case. Its lightness is both bounds,
// so the sharpen pass can get the range from the same half-float texel.
const reduceFrag = (single: boolean, tiled = false) => /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D src;   // display-encoded RGBA8, bottom-up
uniform ivec2 block;     // source pixels per sample
layout(location = 0) out highp vec4 outLab;    // Oklab mean
#define SINGLE ${single ? 1 : 0}
#if !SINGLE
layout(location = 1) out highp vec4 outRange;  // min L, max L of the block's pixels
#endif
${COLOR_GLSL}
void main() {
#if SINGLE
  // Two constants in the unused alpha channel tell FIT how this GPU stores RGBA16F.
  float probe = ${tiled ? "gl_FragCoord.x < 1.0 ? 0.9999 : 1.0 / 32768.0" : "1.0"};
  outLab = vec4(linToOklab(toLinear(texelFetch(src, ivec2(gl_FragCoord.xy), 0).rgb)), probe);
#else
  ivec2 b0 = ivec2(gl_FragCoord.xy) * block;
  vec3 acc = vec3(0.0);
  float lmin = 2.0, lmax = -2.0;
  for (int j = 0; j < block.y; j++) for (int i = 0; i < block.x; i++) {
    vec3 lab = linToOklab(toLinear(texelFetch(src, b0 + ivec2(i, j), 0).rgb));
    acc += lab; lmin = min(lmin, lab.x); lmax = max(lmax, lab.x);
  }
  outLab = vec4(acc / float(block.x * block.y), 1.0);
  outRange = vec4(lmin, lmax, 0.0, 1.0);
#endif
}`;

/** sharpSigma is in fine-grid samples (half an octant dot); a coarser grid gets the same physical width. */
const sigmaFor = (o: Required<SignalOptions>, grid: SampleGrid) => o.sharpSigma * (SAMPLE_GRIDS[grid].sx / SAMPLES_X);

// 1b. SHARPEN, per sample: unsharp mask on L against a Gaussian (SIGMA samples) of the neighbouring samples, clamped
//     to the pixel L range of the 3x3 neighbouring blocks (steeper edges and thin lines, no halos, no new extremes).
//     Channels are stored pre-multiplied by FIT_W so the fit's least squares weighs lightness above chroma.
const sharpenFrag = (o: Required<SignalOptions>, grid: SampleGrid, single: boolean) => /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D lab;
uniform sampler2D range;
layout(location = 0) out highp vec4 outColor;
#define SHARPEN ${o.sharpen > 0 ? 1 : 0}
const float AMOUNT = ${glf(o.sharpen)}, SIGMA = ${glf(sigmaFor(o, grid))};
const int RAD = ${Math.max(1, Math.ceil(2 * sigmaFor(o, grid)))};
${fitWeights(o)}
void main() {
  ivec2 o = ivec2(gl_FragCoord.xy), size = textureSize(lab, 0) - 1;
  vec3 c = texelFetch(lab, o, 0).xyz;
#if SHARPEN
  float blur = 0.0, wsum = 0.0, lmin = 2.0, lmax = -2.0;
  for (int j = -RAD; j <= RAD; j++) for (int i = -RAD; i <= RAD; i++) {
    ivec2 p = clamp(o + ivec2(i, j), ivec2(0), size);
    float w = exp(-0.5 * float(i * i + j * j) / (SIGMA * SIGMA));
    float l = texelFetch(lab, p, 0).x;
    blur += w * l; wsum += w;
    if (abs(i) <= 1 && abs(j) <= 1) {
      vec2 r = ${single ? "vec2(l)" : "texelFetch(range, p, 0).xy"};
      lmin = min(lmin, r.x); lmax = max(lmax, r.y);
    }
  }
  c.x = clamp(c.x + AMOUNT * (c.x - blur / wsum), lmin, lmax);
#endif
  outColor = vec4(c * FIT_W, 1.0);
}`;

// ---------------------------------------------------------------------------------------------- pass 2
// Extra glyphs (indices 256..): Ghostty sprite glyphs with fractional coverage m at the sample grid, generated by
// tools/glyphs/build.py. For each one the fg/bg pair is the exact least-squares solution of
//   min sum_k |x_k - (m_k fg + (1 - m_k) bg)|^2
// over the cell's samples x_k (Oklab): [a b; b c] [fg; bg] = [s1; s0], a = sum m^2, b = sum m(1-m), c = sum (1-m)^2,
// s1 = sum m x, s0 = T - s1. Errors are expressed in the octant search's units (sum over the 8 sub-cell means): the
// octant error at sample level is W + n * E_sub, with W the (pattern-independent) within-sub-cell variance and n the
// samples per sub-cell, so an extra glyph's comparable error is (E_sample - W) / n.
const NX = EXTRA_COUNT;
/** Glyph tier gate: 16-bit words covering every glyph index (0..255 patterns, 256.. extras). */
export const GLYPH_MASK_WORDS = (256 + NX + 15) >> 4;
const EXTRA_PENALTY = 1, EXTRA_BIAS = 0;
const K = SAMPLES_X * SAMPLES_Y;
function extraGlsl(): string {
  if (!NX) return "";
  // s1 = sum_k m_k x_k, unrolled so the sample array is only ever indexed with constants (stays in registers).
  const terms: string[] = [];
  for (let q = 0; q < K / 4; q++) {
    terms.push(`m = xmask[base + ${q}]; s1 += m.x * X[${4 * q}] + m.y * X[${4 * q + 1}] + m.z * X[${4 * q + 2}] + m.w * X[${4 * q + 3}];`);
  }
  return /* glsl */ `
uniform vec4 xmask[${NX * (K / 4)}];
uniform vec4 xconst[${NX}];   // a, b, c, complexity (sub-cell edge units)
uniform float extraPenalty;  // multiplies simplicity * complexity for extra glyphs
uniform float extraBias;     // flat penalty per extra glyph (sub-cell error units)
uniform float extraFloor;    // cheapest extra glyph's penalty: flatter cells skip the extra search
// Error of extra glyph g in sub-cell units (without penalty); fg/bg clamped to a plausible Oklab range.
float extraErr(int g, vec3 T, float s2sub, out vec3 fg, out vec3 bg) {
  int base = g * ${K / 4};
  vec3 s1 = vec3(0.0);
  vec4 m;
  ${terms.join("\n  ")}
  vec3 s0 = T - s1;
  vec4 k = xconst[g];
  float det = k.x * k.z - k.y * k.y;
  fg = (k.z * s1 - k.y * s0) / det;
  bg = (k.x * s0 - k.y * s1) / det;
  fg = vec3(clamp(fg.x, 0.0, 1.0), clamp(fg.yz, -0.4 * FIT_W.y, 0.4 * FIT_W.y));
  bg = vec3(clamp(bg.x, 0.0, 1.0), clamp(bg.yz, -0.4 * FIT_W.y, 0.4 * FIT_W.y));
  // sum |x - (m fg + (1-m) bg)|^2 - sum |x|^2, then shift to sub-cell units
  float e = -2.0 * dot(fg, s1) - 2.0 * dot(bg, s0) + k.x * dot(fg, fg) + 2.0 * k.y * dot(fg, bg) + k.z * dot(bg, bg);
  return e / float(NSUB) + s2sub;
}
float extraCost(int g) { return simplicity * extraPenalty * xconst[g].w + extraBias; }
`;
}

/** Edge count of a 2x4 pattern (internal sub-cell boundaries; same as edges() in the FIT shader). */
function edgesOf(p: number): number {
  let e = 0;
  for (let y = 0; y < 4; y++) e += ((p >> (y * 2)) ^ (p >> (y * 2 + 1))) & 1;
  for (let y = 0; y < 3; y++) for (let x = 0; x < 2; x++) e += ((p >> (y * 2 + x)) ^ (p >> (y * 2 + x + 2))) & 1;
  return e;
}
/** The 127 non-flat partitions, unrolled in Gray-code order: consecutive patterns differ in one sub-cell, so each
 *  candidate costs one vec3 add or subtract on the running sum; its size n, edge count and index are constants. */
function partitionSearchGlsl(): string {
  const out: string[] = [];
  let prev = 0, n = 0;
  for (let i = 1; i < 128; i++) {
    const g = i ^ (i >> 1);
    const bit = 31 - Math.clz32(g ^ prev);
    const add = (g >> bit) & 1;
    n += add ? 1 : -1;
    out.push(`acc ${add ? "+" : "-"}= px[${bit}]; rest = total - acc;`);
    out.push(`if (allowedGlyph(${g})) { float err = s2 - dot(acc, acc) / ${n}.0 - dot(rest, rest) / ${8 - n}.0 + simplicity * ${edgesOf(g)}.0;` +
      ` if (err < bestErr) { bestErr = err; best = ${g}; } }`);
    prev = g;
  }
  return out.join("\n  ");
}

// Match the RGBA16F store that separates SHARPEN and FIT. packHalf2x16 can round
// differently from render targets. For finite Oklab values, normals simply lose
// 13 mantissa bits, and subnormals are integer multiples of 2^-24.
const HALF_STORE = /* glsl */ `
vec3 halfStore(vec3 c, bool nearest, bool flushSmall) {
  uvec3 bits = floatBitsToUint(c);
  if (nearest) bits += uvec3(4095u) + ((bits >> 13) & 1u); // ties to even
  vec3 normal = uintBitsToFloat(bits & uvec3(0xffffe000u));
  vec3 units = c * 16777216.0;
  vec3 small = (nearest ? roundEven(units) : trunc(units)) / 16777216.0;
  const vec3 MIN_NORMAL = vec3(1.0 / 16384.0);
  if (flushSmall) small = mix(vec3(0.0), small, greaterThanEqual(abs(small), MIN_NORMAL));
  return mix(normal, small, lessThan(abs(c), MIN_NORMAL));
}`;

// FIT normally reads weighted samples. With one pixel per dot, one fragment
// can instead sharpen all eight dots from a shared 4x6 tile of REDUCE output.
// The experimental display path also does REDUCE here, keeping intermediates fp32.
type FitInput = "samples" | "lab" | "display";
const fitFrag = (o: Required<SignalOptions>, grid: SampleGrid, input: FitInput = "samples") => {
  const { sx, sy, extras } = SAMPLE_GRIDS[grid];
  const nx = extras ? NX : 0;
  const rad = Math.max(1, Math.ceil(2 * sigmaFor(o, grid)));
  const tiled = input === "lab";
  return /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D samples;  // bottom-up, SX x SY per cell
uniform float simplicity;   // error penalty per internal sub-cell edge (Oklab^2 units)
uniform sampler2D prevOut;
uniform float hysteresis;   // keep the previous glyph unless the new one is better by this much
uniform int hasPrev;
uniform int glyphMask[${GLYPH_MASK_WORDS}];  // glyph tier gate over indices 0..${255 + NX}: bit (i & 15) of word i >> 4
layout(location = 0) out highp vec4 outFg;  // one fragment per cell: fg sRGB + index low byte
layout(location = 1) out highp vec4 outBg;  //                         bg sRGB + index high byte
${COLOR_GLSL}
const int SX = ${sx}, SY = ${sy}, NSUB = (SX / 2) * (SY / 4), NX = ${nx};
bool allowedGlyph(int i) { return ((glyphMask[i >> 4] >> (i & 15)) & 1) != 0; }
vec3 X[SX * SY];            // this cell's samples, row-major, row 0 = top
${fitWeights(o)}            // samples arrive as Oklab * FIT_W
const float CONTRAST = ${glf(o.contrast)}, CONTRAST_MAX = ${glf(o.contrastMax)};

${tiled ? HALF_STORE : ""}
${input !== "samples" ? `
#define SHARPEN ${o.sharpen > 0 ? 1 : 0}
const float AMOUNT = ${glf(o.sharpen)}, SIGMA = ${glf(sigmaFor(o, grid))};
const int R = ${rad}, WX = SX + 2 * R, WY = SY + 2 * R;
void loadTile(int cx, int cyGL) {
  ivec2 size = textureSize(samples, 0) - 1, base = ivec2(cx * SX - R, cyGL * SY - R);
  ${tiled ? `// First column: 0.9999 rounds up to 1 or truncates. Second: 2^-15 may flush to zero.
  bool nearest = texelFetch(samples, ivec2(0, 0), 0).a == 1.0;
  bool flushSmall = texelFetch(samples, ivec2(1, 0), 0).a == 0.0;` : ""}
  float L[WX * WY];
  vec3 C[SX * SY];
  for (int j = 0; j < WY; j++) for (int i = 0; i < WX; i++) {
    vec3 lab = texelFetch(samples, clamp(base + ivec2(i, j), ivec2(0), size), 0).rgb;
    ${tiled ? "" : "lab = linToOklab(toLinear(lab));"}
    L[j * WX + i] = lab.x;
    int dx = i - R, dy = j - R; // sample column, GL row inside the cell (0 = bottom)
    if (dx >= 0 && dx < SX && dy >= 0 && dy < SY) C[(SY - 1 - dy) * SX + dx] = lab;
  }
  for (int y = 0; y < SY; y++) for (int x = 0; x < SX; x++) {
    vec3 c = C[y * SX + x];
#if SHARPEN
    int ci = x + R, cj = SY - 1 - y + R;
    float blur = 0.0, wsum = 0.0, lmin = 2.0, lmax = -2.0;
    for (int j = -R; j <= R; j++) for (int i = -R; i <= R; i++) {
      float w = exp(-0.5 * float(i * i + j * j) / (SIGMA * SIGMA));
      ${tiled ? `// Scale numerator and denominator by the same exact power of two.
      // Distinct row weights prevent the compiler from sharing rounded
      // products across rows in place of the original multiply-adds.
      w *= exp2(float(y));` : ""}
      float l = L[(cj + j) * WX + ci + i];
      blur += w * l; wsum += w;
      if (abs(i) <= 1 && abs(j) <= 1) { lmin = min(lmin, l); lmax = max(lmax, l); }
    }
    c.x = clamp(c.x + AMOUNT * (c.x - blur / wsum), lmin, lmax);
#endif
    X[y * SX + x] = ${tiled ? "halfStore(c * FIT_W, nearest, flushSmall)" : "c * FIT_W"};
  }
}
#define SAMPLE_AT(cx, cyGL, x, y) X[(y) * SX + (x)]` : `
// Sample (x, y) of cell (cx, cyGL), y = 0 at the TOP of the cell.
vec3 sampleAt(int cx, int cyGL, int x, int y) {
  return texelFetch(samples, ivec2(cx * SX + x, cyGL * SY + (SY - 1 - y)), 0).xyz;
}
#define SAMPLE_AT(cx, cyGL, x, y) sampleAt(cx, cyGL, x, y)`}
int edges(int p) {
  int e = 0;
  for (int y = 0; y < 4; y++) e += ((p >> (y * 2)) ^ (p >> (y * 2 + 1))) & 1;
  for (int y = 0; y < 3; y++) for (int x = 0; x < 2; x++) e += ((p >> (y * 2 + x)) ^ (p >> (y * 2 + x + 2))) & 1;
  return e;
}
float partitionError(int p, vec3 px[8], vec3 total, float s2, out vec3 on, out vec3 off) {
  on = vec3(0.0);
  int n = 0;
  for (int i = 0; i < 8; i++) if (((p >> i) & 1) == 1) { on += px[i]; n++; }
  if (n == 0 || n == 8) { on = off = total / 8.0; return s2 - dot(total, total) / 8.0; }
  off = total - on;
  float err = s2 - dot(on, on) / float(n) - dot(off, off) / float(8 - n);
  on /= float(n); off /= float(8 - n);
  return err;
}
// [SIGNAL] Moment-preserving contrast (as in block truncation coding): region means blur edges and fine detail, so
// stretch fg/bg apart about their coverage-weighted mean by k = 1 + CONTRAST * (sd(samples) / sd(two-colour cell) - 1)
// (0 = region means, 1 = the cell keeps its samples' full variance), k <= CONTRAST_MAX, then clamp to the samples'
// per-channel range so no colour is invented. cover = share of the cell drawn in fg. Self-contained: re-reads samples.
void keepContrast(int cx, int cyGL, float cover, inout vec3 fg, inout vec3 bg) {
  if (CONTRAST <= 0.0 || cover <= 0.0 || cover >= 1.0) return;
  vec3 m = vec3(0.0), lo = vec3(1e9), hi = vec3(-1e9);
  float s2 = 0.0;
  for (int y = 0; y < SY; y++) for (int x = 0; x < SX; x++) {
    vec3 v = SAMPLE_AT(cx, cyGL, x, y);
    m += v; s2 += dot(v, v); lo = min(lo, v); hi = max(hi, v);
  }
  const float N = float(SX * SY);
  m /= N;
  float total = s2 / N - dot(m, m);
  vec3 dlt = fg - bg;
  float between = cover * (1.0 - cover) * dot(dlt, dlt);
  if (between < 1e-9 || total <= between) return;
  float k = min(1.0 + CONTRAST * (sqrt(total / between) - 1.0), CONTRAST_MAX);
  vec3 mu = cover * fg + (1.0 - cover) * bg;
  fg = clamp(mu + (fg - mu) * k, lo, hi);
  bg = clamp(mu + (bg - mu) * k, lo, hi);
}
int ones(int p) { int n = 0; for (int i = 0; i < 8; i++) n += (p >> i) & 1; return n; } // [SIGNAL]
${nx ? extraGlsl() : ""}
void main() {
  ivec2 o = ivec2(gl_FragCoord.xy);
  int cx = o.x;
  ${input !== "samples" ? "loadTile(cx, o.y);" : "for (int y = 0; y < SY; y++) for (int x = 0; x < SX; x++) X[y * SX + x] = sampleAt(cx, o.y, x, y);"}
  // Octant sub-cells: 2x4, each the mean of (SX/2) x (SY/4) samples. Sub-cell i = row * 2 + col, row 0 on top.
  vec3 px[8];
  vec3 total = vec3(0.0);
  float s2 = 0.0;
  const int bw = SX / 2, bh = SY / 4;
  for (int y = 0; y < 4; y++) for (int x = 0; x < 2; x++) {
    vec3 acc = vec3(0.0);
    for (int j = 0; j < bh; j++) for (int i = 0; i < bw; i++) acc += X[(y * bh + j) * SX + x * bw + i];
    vec3 lab = acc / float(bw * bh);
    px[y * 2 + x] = lab; total += lab; s2 += dot(lab, lab);
  }
  vec3 on, off, bestOn, bestOff;
  int best = 0;
  float bestErr = partitionError(0, px, total, s2, bestOn, bestOff);
  float flatErr = bestErr;
  // Every non-flat partition cuts at least two edges of the 2x4 grid.
  // Its squared error is nonnegative, so its cost is at least 2*simplicity.
  // Leave one full edge of slack for cancellation in the Gray-code sums,
  // and keep the full search when that slack is small relative to s2
  // (256 highp float epsilons). Zero penalty always searches all patterns.
  if (max(flatErr, s2 / 32768.0) >= simplicity) {
    vec3 acc = vec3(0.0), rest;
    ${partitionSearchGlsl()}
  }
  if (best != 0) partitionError(best, px, total, s2, bestOn, bestOff);
#if ${nx ? 1 : 0}
  // Extra glyphs only where some could win: their error is >= 0, so they need flatErr > their penalty.
  if (flatErr > extraFloor) {
    vec3 T = total * float(NSUB);
    for (int g = 0; g < NX; g++) {
      if (!allowedGlyph(256 + g)) continue;
      float err = extraErr(g, T, s2, on, off) + extraCost(g);
      if (err < bestErr) { bestErr = err; best = 256 + g; bestOn = on; bestOff = off; }
    }
  }
#endif
  if (hasPrev == 1) {
    ivec2 pp = ivec2(cx * 2, o.y);
    int prev = int(texelFetch(prevOut, pp, 0).a * 255.0 + 0.5) | (int(texelFetch(prevOut, pp + ivec2(1, 0), 0).a * 255.0 + 0.5) << 8);
    float keep = bestErr + hysteresis;
    if (prev != best && prev < 128 && allowedGlyph(prev)) {
      float err = partitionError(prev, px, total, s2, on, off) + simplicity * float(edges(prev));
      if (err <= keep) { best = prev; bestOn = on; bestOff = off; }
    }
#if ${nx ? 1 : 0}
    else if (prev != best && prev >= 256 && prev < 256 + NX && allowedGlyph(prev)) {
      float err = extraErr(prev - 256, total * float(NSUB), s2, on, off) + extraCost(prev - 256);
      if (err <= keep) { best = prev; bestOn = on; bestOff = off; }
    }
#endif
  }
  if (best == 0) bestOn = bestOff;
  else {
    float cover = float(ones(best & 255)) / 8.0;
#if ${nx ? 1 : 0}
    if (best >= 256) { vec4 k = xconst[best - 256]; cover = (k.x + k.y) / float(SX * SY); }
#endif
    keepContrast(cx, o.y, cover, bestOn, bestOff);
  }
  outFg = vec4(toSrgb(oklabToLin(bestOn / FIT_W)), float(best & 255) / 255.0);
  outBg = vec4(toSrgb(oklabToLin(bestOff / FIT_W)), float(best >> 8) / 255.0);
}`;
};

// ---------------------------------------------------------------------------------------------- pass 3
// Interleave the per-cell fg/bg attachments into the (2*cols) x rows readback layout.
const INTERLEAVE_FRAG = /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D fgTex, bgTex;
layout(location = 0) out highp vec4 outColor;
void main() {
  ivec2 o = ivec2(gl_FragCoord.xy);
  ivec2 c = ivec2(o.x >> 1, o.y);
  outColor = (o.x & 1) == 0 ? texelFetch(fgTex, c, 0) : texelFetch(bgTex, c, 0);
}`;

function pass(frag: string, uniforms: Record<string, THREE.IUniform>) {
  const mat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: frag, uniforms, depthTest: false, depthWrite: false,
  });
  const scene = new THREE.Scene();
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  scene.add(quad);
  return { mat, scene };
}

/** Opt-in GPU pass timing (page URL ?gpuprof=1, i.e. `--param gpuprof=1`): EXT_disjoint_timer_query_webgl2 around
 *  each pass, averages logged with console.warn (forwarded to .logs/page.log) every 60 frames. */
export class PassProfiler {
  private ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private pending: { q: WebGLQuery; name: string }[][] = [];
  private cur: { q: WebGLQuery; name: string }[] = [];
  private sums = new Map<string, number>();
  private frames = 0;
  constructor(private gl: WebGL2RenderingContext) {
    this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2") as PassProfiler["ext"];
  }
  time<T>(name: string, f: () => T): T {
    if (!this.ext) return f();
    const q = this.gl.createQuery()!;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    try { return f(); } finally { this.gl.endQuery(this.ext.TIME_ELAPSED_EXT); this.cur.push({ q, name }); }
  }
  endFrame() {
    if (!this.ext) return;
    this.pending.push(this.cur); this.cur = [];
    const gl = this.gl;
    while (this.pending.length && this.pending[0].every((e) => gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE))) {
      const set = this.pending.shift()!;
      const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT);
      for (const e of set) {
        if (!disjoint) this.sums.set(e.name, (this.sums.get(e.name) ?? 0) + gl.getQueryParameter(e.q, gl.QUERY_RESULT) / 1e6);
        gl.deleteQuery(e.q);
      }
      if (!disjoint && ++this.frames === 60) {
        console.warn("gpuprof ms/frame: " + [...this.sums].map(([k, v]) => `${k} ${(v / 60).toFixed(2)}`).join(", "));
        this.sums.clear(); this.frames = 0;
      }
    }
  }
}
const PROFILE = typeof location !== "undefined" && new URLSearchParams(location.search).get("gpuprof") === "1";
// --param fused=0 keeps the separate reference draws. The pre-existing
// --param fused=1 experiment skips *both* half-float stores and changes results.
const FUSED = typeof location !== "undefined" ? new URLSearchParams(location.search).get("fused") : null;

function fitInput(grid: SampleGrid, single: boolean, signal: Required<SignalOptions>, allowTiling: boolean): FitInput {
  if (grid !== "dots" || !single) return "samples";
  if (FUSED === "1") return "display";
  if (!allowTiling || FUSED === "0" || signal.sharpSigma !== SIGNAL_DEFAULTS.sharpSigma ||
      signal.sharpen !== SIGNAL_DEFAULTS.sharpen || signal.chromaW !== SIGNAL_DEFAULTS.chromaW) return "samples";
  return "lab";
}

// The prefilter converts display bytes to linear light itself. In particular,
// an SRGB8_ALPHA8 texture would silently apply this conversion twice on fetch.
function displayTexture(target: THREE.WebGLRenderTarget, width: number, height: number) {
  if (target.width !== width || target.height !== height) throw new Error(`Expected a ${width}x${height} capture target`);
  const tex = target.texture;
  if (target.depth !== 1 || target.textures.length !== 1 || "isWebGLCubeRenderTarget" in target ||
      "isWebGLArrayRenderTarget" in target || "isWebGL3DRenderTarget" in target ||
      (target.samples > 0 && target.resolveColorBuffer === false) ||
      tex.type !== THREE.UnsignedByteType || tex.format !== THREE.RGBAFormat ||
      !(tex.internalFormat === "RGBA8" || (tex.internalFormat === null && tex.colorSpace === THREE.NoColorSpace))) {
    throw new Error("Octant capture needs a resolved 2D RGBA8 target with final sRGB bytes. Use NoColorSpace and apply output conversion in the final pass.");
  }
  return tex;
}

export class OctantFitter {
  private src: THREE.FramebufferTexture | null = null;
  private blocks: THREE.WebGLRenderTarget | null = null; // REDUCE output: [Oklab mean, L range]
  private samples: THREE.WebGLRenderTarget | null = null;
  private cells: THREE.WebGLRenderTarget | null = null; // cols x rows, 2 attachments (fg, bg)
  private targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] | null = null;
  private flip = 0;
  private fresh = true;
  private signal: Required<SignalOptions> = { ...SIGNAL_DEFAULTS };
  private sampleGrid: SampleGrid = "fine";
  private single = true;
  private input: FitInput = "samples";
  private reduce = pass(reduceFrag(this.single), { src: { value: null }, block: { value: new THREE.Vector2(1, 1) } });
  private sharpen = pass(sharpenFrag(this.signal, this.sampleGrid, this.single), { lab: { value: null }, range: { value: null } });
  private fit = pass(fitFrag(this.signal, this.sampleGrid), {
    samples: { value: null }, simplicity: { value: 0.0004 }, prevOut: { value: null }, hysteresis: { value: 0.0008 }, hasPrev: { value: 0 },
    glyphMask: { value: new Array(GLYPH_MASK_WORDS).fill(0xffff) },
    ...(NX ? { xmask: { value: EXTRA_MASKS }, xconst: { value: EXTRA_CONSTS }, extraPenalty: { value: 1 }, extraBias: { value: 0 }, extraFloor: { value: 0 } } : {}),
  });
  changeMap: THREE.WebGLRenderTarget | null = null;
  private compare?: ReturnType<typeof pass>;
  private interleave = pass(INTERLEAVE_FRAG, { fgTex: { value: null }, bgTex: { value: null } });
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private prof: PassProfiler | null;
  constructor(private renderer: THREE.WebGLRenderer, private readonly allowTiling = true) {
    this.prof = PROFILE ? new PassProfiler(renderer.getContext() as WebGL2RenderingContext) : null;
  }

  /** cellW/cellH: rendered pixels per cell; must be multiples of the sample grid (4x8 fine, 2x4 dots).
   *  extra: penalty scale (x simplicity x complexity) and flat bias for the extra glyphs (tuning; defaults below).
   *  signal: sampling / colour tuning (SIGNAL_DEFAULTS when omitted). grid: see SampleGrid. */
  configure(cols: number, rows: number, cellW: number, cellH: number, simplicity: number, hysteresis: number,
    extra: { penalty?: number; bias?: number } = {}, signal?: SignalOptions, grid: SampleGrid = "fine") {
    const { sx, sy } = SAMPLE_GRIDS[grid];
    if (cellW % sx || cellH % sy) throw new Error(`cell raster ${cellW}x${cellH} is not a multiple of ${sx}x${sy}`);
    const single = cellW === sx && cellH === sy;
    if (signal || grid !== this.sampleGrid || single !== this.single) {
      if (signal) this.signal = { ...SIGNAL_DEFAULTS, ...signal };
      this.sampleGrid = grid;
      this.single = single;
      this.input = fitInput(grid, single, this.signal, this.allowTiling);
      this.reduce.mat.fragmentShader = reduceFrag(single, this.input === "lab"); this.reduce.mat.needsUpdate = true;
      this.sharpen.mat.fragmentShader = sharpenFrag(this.signal, grid, single); this.sharpen.mat.needsUpdate = true;
      this.fit.mat.fragmentShader = fitFrag(this.signal, grid, this.input); this.fit.mat.needsUpdate = true;
    }
    this.changeMap?.dispose(); this.changeMap = null;
    this.src?.dispose(); this.blocks?.dispose(); this.samples?.dispose(); this.cells?.dispose(); this.targets?.forEach((t) => t.dispose());
    this.src = new THREE.FramebufferTexture(cols * cellW, rows * cellH);
    this.src.minFilter = this.src.magFilter = THREE.NearestFilter;
    const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false };
    this.blocks = this.input === "display" ? null : new THREE.WebGLRenderTarget(cols * sx, rows * sy, { ...nearest, type: THREE.HalfFloatType, count: single ? 1 : 2 });
    this.samples = this.input === "samples" ? new THREE.WebGLRenderTarget(cols * sx, rows * sy, { ...nearest, type: THREE.HalfFloatType }) : null;
    this.cells = new THREE.WebGLRenderTarget(cols, rows, { ...nearest, count: 2 });
    const mk = () => new THREE.WebGLRenderTarget(cols * 2, rows, nearest);
    this.targets = [mk(), mk()];
    const iu = this.interleave.mat.uniforms;
    iu.fgTex.value = this.cells.textures[0];
    iu.bgTex.value = this.cells.textures[1];
    this.fresh = true;
    const ru = this.reduce.mat.uniforms;
    ru.src.value = this.src;
    (ru.block.value as THREE.Vector2).set(cellW / sx, cellH / sy);
    const su = this.sharpen.mat.uniforms;
    su.lab.value = this.blocks?.textures[0] ?? null;
    su.range.value = this.blocks?.textures[1] ?? null;
    const fu = this.fit.mat.uniforms;
    fu.samples.value = this.samples?.texture ?? this.blocks?.texture ?? this.src;
    fu.simplicity.value = simplicity;
    fu.hysteresis.value = hysteresis;
    if (NX) {
      const penalty = extra.penalty ?? EXTRA_PENALTY, bias = extra.bias ?? EXTRA_BIAS;
      let minComplexity = Infinity;
      for (let g = 0; g < NX; g++) minComplexity = Math.min(minComplexity, EXTRA_CONSTS[g * 4 + 3]);
      fu.extraPenalty.value = penalty;
      fu.extraBias.value = bias;
      fu.extraFloor.value = simplicity * penalty * minComplexity + bias;
    }
  }

  /** Glyph tier gate (GLYPH_MASK_WORDS x 16 bits over all glyph indices; for a pattern p < 128 the bit means "p or ~p
   *  is displayable"); null = every glyph. */
  setGlyphMask(words: number[] | null) {
    this.fit.mat.uniforms.glyphMask.value = words ?? new Array(GLYPH_MASK_WORDS).fill(0xffff);
    this.fresh = true;
  }

  /** Discontinuity (camera cut, resize): drop glyph history. */
  reset() { this.fresh = true; }

  /** Borrow the final display texture for this draw, or copy the canvas when no target is supplied. */
  run(source: THREE.WebGLRenderTarget | null = null, changes?: ChangedTiles): THREE.WebGLRenderTarget {
    const r = this.renderer;
    const copy = this.src!;
    const input = source ? displayTexture(source, copy.image.width, copy.image.height) : copy;
    const fu = this.fit.mat.uniforms;
    const inputUniform = this.input === "display" ? fu.samples : this.reduce.mat.uniforms.src;
    const [a, b] = this.targets!;
    const out = this.flip ? b : a, prev = this.flip ? a : b;
    const before = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel();
    const toneMapping = r.toneMapping, autoClear = r.autoClear, shadows = r.shadowMap.autoUpdate;
    const t = <T>(name: string, f: () => T) => (this.prof ? this.prof.time(name, f) : f());
    try {
      if (!source) {
        r.setRenderTarget(null);
        t("copy", () => r.copyFramebufferToTexture(copy));
      }
      inputUniform.value = input;
      r.toneMapping = THREE.NoToneMapping;
      r.autoClear = false;
      r.shadowMap.autoUpdate = false;
      if (this.blocks) {
        r.setRenderTarget(this.blocks);
        t("reduce", () => r.render(this.reduce.scene, this.camera));
      }
      if (this.samples) {
        r.setRenderTarget(this.samples);
        t("sharpen", () => r.render(this.sharpen.scene, this.camera));
      }
      fu.prevOut.value = prev.texture;
      fu.hasPrev.value = this.fresh ? 0 : 1;
      r.setRenderTarget(this.cells);
      const label = this.input === "display" ? "fit(fused)" : this.input === "lab" ? "fit(tiled)" : "fit";
      t(label, () => r.render(this.fit.scene, this.camera));
      r.setRenderTarget(out);
      t("interleave", () => r.render(this.interleave.scene, this.camera));
      if (changes) {
        const compare = this.compare ??= pass(CHANGES_FRAG, { currentFrame: { value: null }, lastFrame: { value: null } });
        compare.mat.uniforms.currentFrame.value = out.texture;
        compare.mat.uniforms.lastFrame.value = prev.texture;
        this.changeMap ??= new THREE.WebGLRenderTarget(changes.cols, changes.rows, { depthBuffer: false });
        r.setRenderTarget(this.changeMap);
        t("changes", () => r.render(compare.scene, this.camera));
      }
      this.prof?.endFrame();
      this.fresh = false;
      this.flip ^= 1;
      return out;
    } finally {
      inputUniform.value = copy;
      r.toneMapping = toneMapping; r.autoClear = autoClear; r.shadowMap.autoUpdate = shadows;
      r.setRenderTarget(before, face, level);
    }
  }
}
