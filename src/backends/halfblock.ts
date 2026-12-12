// `half-block` backend: each cell shows two vertically stacked pixels as U+2580 (fg = top, bg = bottom).
// Deterministic, CPU-only, no weights. Includes its own diff encoder so it can serve as the fallback path.
import type { DisplayCaps } from "../caps";
import { MAX_FRAME_PIXELS } from "../protocol";
import { CellEncoder } from "./cells";
import { nativeEncoder } from "./native";
import type { Backend, BackendOutput, GridSpec } from "./types";

const enc = new TextEncoder();
const DIGITS: Uint8Array[] = Array.from({ length: 1000 }, (_, i) => enc.encode(String(i)));
const UPPER_HALF = [0xe2, 0x96, 0x80]; // ▀

export class HalfBlockBackend implements Backend {
  readonly name = "half-block";
  useNative = true;
  /** Supersampling factor per output pixel (2 = each half-cell averages a 2x2 block of rendered pixels). */
  constructor(private ss = 2, private tolerance = 0) {}

  cellRaster() { return { w: this.ss, h: 2 * this.ss }; }
  get description() { return `half-block (${this.ss}x supersampled, CPU)`; }

  private grid: GridSpec | null = null;
  private shown: Uint8Array | null = null; // rows*cols*6: top rgb, bottom rgb
  private valid = false;
  private out = new Uint8Array(0);
  /** ▀ in 24-bit colour is the native path; other displays go through the generic tier encoder. */
  private tiered: CellEncoder | null = null;

  setDisplay(d: DisplayCaps) {
    this.tiered = d.color === "truecolor" && d.glyphs !== "ascii" ? null : new CellEncoder(d, this.tolerance);
    if (this.grid) { this.tiered?.reset(this.grid); this.valid = false; }
  }
  setTolerance(t: number) { this.tolerance = t; if (this.tiered) this.tiered.tolerance = t; }

  async init() {}
  async reset(grid: GridSpec) {
    const { rows, cols, top, left } = grid;
    if (![rows, cols, top, left, this.ss].every(Number.isSafeInteger) || rows < 1 || cols < 1 || top < 0 || left < 0 ||
      top + rows > 65535 || left + cols > 65535 || this.ss < 1 || rows * cols * 2 * this.ss ** 2 > MAX_FRAME_PIXELS)
      throw new Error("invalid half-block grid or supersampling factor");
    this.grid = { ...grid };
    this.tiered?.reset(this.grid);
    this.shown = new Uint8Array(grid.rows * grid.cols * 6);
    this.valid = false;
    this.out = new Uint8Array(rows * cols * 55 + 4); // CUP + two 24-bit SGRs + ▀, padded native stores
  }
  async dispose() {}

  async render(pixels: Uint8Array, width: number, height: number): Promise<BackendOutput> {
    const g = this.grid!;
    if (width !== g.cols * this.ss || height !== g.rows * this.ss * 2 || pixels.length !== width * height * 4)
      throw new Error("half-block frame does not match grid");
    const t0 = performance.now();
    const ss = this.ss, inv = 1 / (ss * ss), stride = width * 4;
    const shown = this.shown!, out = this.out, tol = this.tolerance;
    const nat = !this.tiered && this.useNative ? nativeEncoder() : null;
    if (nat) {
      const size = nat.encode_halves(pixels, shown, this.valid ? 1 : 0, g.rows, g.cols, g.top + 1, g.left + 1,
        ss, Math.max(0, Math.min(255, Math.floor(tol))), out);
      this.valid = true;
      return { ansi: out.subarray(0, size), renderMs: performance.now() - t0, encodeMs: 0 };
    }
    let o = 0, curR = -1, curC = -1;
    let fg = -1, bg = -1; // packed current SGR colours in the stream (-1 = unknown)
    const put = (b: Uint8Array) => { out.set(b, o); o += b.length; };
    const num = (n: number) => put(DIGITS[n] ?? enc.encode(String(n)));
    const cur = new Uint8Array(6);
    const te = this.tiered;
    te?.begin();
    for (let r = 0; r < g.rows; r++) {
      for (let c = 0; c < g.cols; c++) {
        // Average the top and bottom half-cell blocks. Rows are bottom-up in the buffer.
        for (let half = 0; half < 2; half++) {
          let sr = 0, sg = 0, sb = 0;
          const y0 = (r * 2 + half) * ss;
          for (let dy = 0; dy < ss; dy++) {
            let p = (height - 1 - (y0 + dy)) * stride + c * ss * 4;
            for (let dx = 0; dx < ss; dx++, p += 4) { sr += pixels[p]; sg += pixels[p + 1]; sb += pixels[p + 2]; }
          }
          cur[half * 3] = (sr * inv + 0.5) | 0; cur[half * 3 + 1] = (sg * inv + 0.5) | 0; cur[half * 3 + 2] = (sb * inv + 0.5) | 0;
        }
        if (te) { te.cell(r, c, 0x0f, cur[0], cur[1], cur[2], cur[3], cur[4], cur[5]); continue; } // ▀: fg = top
        const k = (r * g.cols + c) * 6;
        if (this.valid) {
          let same = true;
          for (let j = 0; j < 6; j++) if (Math.abs(cur[j] - shown[k + j]) > tol) { same = false; break; }
          if (same) continue;
        }
        shown.set(cur, k);
        if (curR !== r || curC !== c) {
          out[o++] = 0x1b; out[o++] = 0x5b; num(g.top + r + 1); out[o++] = 0x3b; num(g.left + c + 1); out[o++] = 0x48;
        }
        const top = (cur[0] << 16) | (cur[1] << 8) | cur[2];
        const bot = (cur[3] << 16) | (cur[4] << 8) | cur[5];
        const solid = top === bot;
        if (!solid && top !== fg) {
          put(SGR_FG); num(cur[0]); out[o++] = 0x3b; num(cur[1]); out[o++] = 0x3b; num(cur[2]); out[o++] = 0x6d; fg = top;
        }
        if (bot !== bg) {
          put(SGR_BG); num(cur[3]); out[o++] = 0x3b; num(cur[4]); out[o++] = 0x3b; num(cur[5]); out[o++] = 0x6d; bg = bot;
        }
        if (solid) out[o++] = 0x20; else { out[o++] = UPPER_HALF[0]; out[o++] = UPPER_HALF[1]; out[o++] = UPPER_HALF[2]; }
        curR = r; curC = c + 1;
      }
    }
    if (te) return { ansi: te.finish(), renderMs: performance.now() - t0, encodeMs: 0 };
    this.valid = true;
    return { ansi: out.subarray(0, o), renderMs: performance.now() - t0, encodeMs: 0 };
  }
}

const SGR_FG = new TextEncoder().encode("\x1b[38;2;");
const SGR_BG = new TextEncoder().encode("\x1b[48;2;");
