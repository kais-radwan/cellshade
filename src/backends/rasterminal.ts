// Optional comparison adapter for the pinned Rasterminal Framebuffer.
// Only its truecolor Unicode 1x2 backend is reachable from this interface.
import { dlopen, FFIType, type Pointer } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";
import type { Backend, GridSpec } from "./types";
import type { DisplayCaps } from "../caps";
import { MAX_FRAME_PIXELS } from "../protocol";

const { ptr, i32 } = FFIType;
const api = {
  blocks_create: { args: [i32, i32, i32], returns: ptr },
  blocks_free: { args: [ptr], returns: FFIType.void },
  blocks_stage: { args: [ptr, ptr, i32], returns: i32 },
  blocks_present: { args: [ptr, ptr, i32], returns: i32 },
} as const;
export const libraryPath = path.resolve(import.meta.dir, "../../.cache/bench/blocks.so");
function load() {
  if (!fs.existsSync(libraryPath)) throw new Error("Run scripts/setup-bench.sh blocks first");
  return dlopen(libraryPath, api);
}

const begin = Buffer.from("\x1b[?2026h"), end = Buffer.from("\x1b[0m\x1b[?2026l");

export class RasterminalBackend implements Backend {
  readonly name = "rasterminal";
  readonly description = "Rasterminal (truecolor Unicode half-blocks)";
  private lib = load();
  private fb: Pointer | bigint | null = null;
  private width = 0;
  private height = 0;
  private out = Buffer.alloc(0);

  constructor(private discard = false) {}
  cellRaster() { return { w: 1, h: 2 }; }
  async init() {}
  setDisplay(d: DisplayCaps) {
    if (d.color !== "truecolor" || d.glyphs === "ascii")
      throw new Error("The Rasterminal comparison needs truecolor and Unicode half-blocks");
  }
  async reset({ cols, rows, top, left }: GridSpec) {
    if (top || left || !Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 1 || rows < 1 ||
        cols > 65535 || rows > 32767 || cols * rows * 2 > MAX_FRAME_PIXELS)
      throw new Error("Invalid Rasterminal grid");
    if (this.fb) this.lib.symbols.blocks_free(this.fb);
    this.fb = this.lib.symbols.blocks_create(cols, rows, +!this.discard);
    if (!this.fb) throw new Error("Rasterminal framebuffer allocation failed");
    this.width = cols;
    this.height = rows * 2;
    if (!this.discard) this.out = Buffer.alloc(cols * rows * 55 + 32);
  }
  stage(pixels: Uint8Array) {
    if (!this.fb || pixels.length !== this.width * this.height * 4 ||
        this.lib.symbols.blocks_stage(this.fb, pixels, pixels.length) !== 0)
      throw new Error("Rasterminal input does not match the grid");
  }
  present() {
    if (!this.fb) throw new Error("Missing Rasterminal framebuffer");
    const size = this.lib.symbols.blocks_present(this.fb, this.discard ? null : this.out, this.out.length);
    if (size < 0 || (!this.discard && size > this.out.length)) throw new Error("Rasterminal encode failed");
    return size;
  }
  bytes(size: number) {
    if (this.discard) throw new Error("Output was discarded");
    return this.out.subarray(0, size);
  }
  async render(pixels: Uint8Array, width: number, height: number) {
    if (width !== this.width || height !== this.height) throw new Error("Rasterminal frame size mismatch");
    const start = performance.now();
    this.stage(pixels);
    const staged = performance.now();
    const frame = this.bytes(this.present());
    // Session brackets the complete write, including its own optional HUD.
    if (frame.length && (!frame.subarray(0, begin.length).equals(begin) || !frame.subarray(-end.length).equals(end)))
      throw new Error("Unexpected Rasterminal frame brackets");
    const ansi = frame.subarray(begin.length, -end.length);
    return { ansi, renderMs: staged - start, encodeMs: performance.now() - staged };
  }
  async dispose() {
    if (this.fb) this.lib.symbols.blocks_free(this.fb);
    this.fb = null;
    this.lib.close();
  }
}
