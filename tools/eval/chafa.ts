import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";
import { GLYPH_TABLE } from "../../src/backends/glyph-table";
import { compileLibrary } from "../../src/native";
import { MAX_FRAME_PIXELS } from "../../src/protocol";
import { median } from "../bench-util";

interface Seq { name: string; cols: number; rows: number; width: number; height: number; frames: number }

export function chafaFit(sequences: Seq[], dataset: string, outDir: string, threads: number) {
  const pkg = Bun.spawnSync(["pkg-config", "--cflags", "--libs", "chafa"]);
  if (pkg.exitCode !== 0) throw new Error("install libchafa and pkg-config to use --chafa");
  const so = compileLibrary(path.join(import.meta.dir, "chafa.c"), pkg.stdout.toString().trim().split(/\s+/));
  const { ptr, i32, f64 } = FFIType;
  const { symbols } = dlopen(so, {
    symbols_new: { args: [i32, i32, ptr, i32, i32], returns: ptr },
    symbols_fit: { args: [ptr, ptr, i32, i32, ptr, i32, ptr], returns: f64 },
    symbols_free: { args: [ptr], returns: FFIType.void },
  });
  const codes = Uint32Array.from(GLYPH_TABLE, c => c.codePointAt(0)!);
  const times: Record<string, unknown> = {};
  for (const { name, cols, rows, width, height, frames } of sequences) {
    if (![cols, rows, width, height, frames].every(n => Number.isSafeInteger(n) && n > 0) ||
        cols > width || rows > height || width * height > MAX_FRAME_PIXELS)
      throw new Error("invalid Chafa frame geometry or frame count for " + name);
    const out = new Uint8Array(cols * rows * 8), rgba = new Uint8Array(width * height * 4);
    const canvas = symbols.symbols_new(cols, rows, codes, codes.length, threads);
    if (!canvas) throw new Error("cannot create Chafa canvas");
    const ms = [];
    fs.mkdirSync(path.join(outDir, name), { recursive: true });
    try {
      for (let f = 0; f < frames; f++) {
        const suffix = String(f).padStart(4, "0") + ".rgba";
        const data = fs.readFileSync(path.join(dataset, name, "frame_" + suffix));
        if (data.length !== rgba.length) throw new Error("wrong RGBA frame size");
        const stride = width * 4;
        for (let y = 0; y < height; y++)
          rgba.set(data.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride);
        const t = symbols.symbols_fit(canvas, rgba, width, height, codes, codes.length, out);
        if (t < 0) throw new Error("unexpected Chafa symbol U+" + (-1 - t).toString(16));
        ms.push(t);
        fs.writeFileSync(path.join(outDir, name, "cells_" + suffix), out);
      }
    } finally { symbols.symbols_free(canvas); }
    times[name] = { p50: median(ms), max: Math.max(...ms), samplesMs: ms };
  }
  return times;
}
