// `capture` backend: writes each received RGBA frame (bottom-up, exactly as read back) to disk instead of drawing
// it. Used with lockstep capture to build deterministic evaluation datasets (tools/eval).
import fs from "node:fs";
import path from "node:path";
import type { Backend, BackendOutput, GridSpec } from "./types";

export class CaptureBackend implements Backend {
  readonly name = "capture";
  private n = 0;
  private grid: GridSpec | null = null;
  constructor(private outDir: string, private raster: { w: number; h: number }, private meta: Record<string, unknown>) {}
  cellRaster() { return this.raster; }
  get description() { return `capture -> ${this.outDir}`; }
  async init() { fs.mkdirSync(this.outDir, { recursive: true }); }
  async reset(grid: GridSpec) { this.grid = grid; this.n = 0; }
  async render(pixels: Uint8Array, width: number, height: number): Promise<BackendOutput> {
    fs.writeFileSync(path.join(this.outDir, `frame_${String(this.n).padStart(4, "0")}.rgba`), pixels);
    this.n++;
    fs.writeFileSync(path.join(this.outDir, "meta.json"), JSON.stringify({
      ...this.meta, cols: this.grid!.cols, rows: this.grid!.rows, cellW: this.raster.w, cellH: this.raster.h,
      width, height, frames: this.n, layout: "RGBA8, rows bottom-up",
    }, null, 2));
    return { ansi: new Uint8Array(0), renderMs: 0, encodeMs: 0 };
  }
  async dispose() {}
}
