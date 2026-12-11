#!/usr/bin/env bun
// Scores a display tier from GPU cell grids that an earlier `run.ts` saved, without re-running the GPU:
// the host tier encoder runs over every frame in order (diff state, tolerance and hysteresis as at runtime),
// and the cells *as the terminal would show them* (palette colours, tier glyphs) are scored by metrics.py.
//
//   bun tools/eval/tiers.ts --from baseline --name c16 --colors 16 [--glyphs octant] [--dither on|off] [--sheets]
//
// For glyph tiers other than octant, pass --from a run made with `run.ts --glyphs <tier>` (the FIT pass gated
// to that tier); otherwise the host projects octant patterns onto the tier, which is a lower bound.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { OctantBackend } from "../../src/backends/octant";
import { headlessCaps } from "../../src/caps";

const ROOT = path.resolve(import.meta.dir, "../..");
const { values: a } = parseArgs({
  options: {
    from: { type: "string", default: "baseline" },
    name: { type: "string", default: "tier" },
    dataset: { type: "string", default: path.join(ROOT, ".eval/frames") },
    colors: { type: "string", default: "256" },
    glyphs: { type: "string", default: "octant" },
    dither: { type: "string", default: "auto" },
    "bold-bright": { type: "boolean", default: false }, // Linux console: fg 16 via bold, bg 8 only, VGA palette
    tolerance: { type: "string", default: "2" },
    sheets: { type: "boolean", default: false },
    seqs: { type: "string" },
    masks: { type: "string", default: path.join(ROOT, "tools/glyphs/masks-8x16.npy") },
  },
});
const src = path.join(ROOT, ".eval/results", a.from!);
const outDir = path.join(ROOT, ".eval/results", a.name!);
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const display = headlessCaps({ colors: a.colors, glyphs: a.glyphs });
if (a.dither !== "auto") display.dither = a.dither === "on";
if (a["bold-bright"]) {
  const { VGA16 } = await import("../../src/palette");
  display.boldBright = true; display.palette16 = VGA16.map((c) => [...c] as [number, number, number]); display.paletteSource = "vga";
}
const names = fs.readdirSync(src).filter((d) => fs.existsSync(path.join(src, d, "cells_0000.rgba")) && fs.existsSync(path.join(a.dataset!, d, "meta.json")))
  .filter((d) => !a.seqs || a.seqs.split(",").includes(d)).sort();
const bytes: Record<string, number[]> = {};
const encMs: number[] = [];
for (const name of names) {
  const s = JSON.parse(fs.readFileSync(path.join(a.dataset!, name, "meta.json"), "utf8"));
  const enc = new OctantBackend(1, +a.tolerance!);
  await enc.reset({ cols: s.cols, rows: s.rows, top: 0, left: 0 });
  enc.setDisplay(display);
  fs.mkdirSync(path.join(outDir, name), { recursive: true });
  bytes[name] = [];
  for (let i = 0; i < s.frames; i++) {
    const f = `cells_${String(i).padStart(4, "0")}`;
    const gpu = path.join(src, name, fs.existsSync(path.join(src, name, `${f}.gpu`)) ? `${f}.gpu` : `${f}.rgba`);
    const cells = new Uint8Array(fs.readFileSync(gpu));
    const t0 = performance.now();
    bytes[name].push((await enc.render(cells, s.cols * 2, s.rows)).ansi.length);
    encMs.push(performance.now() - t0);
    fs.writeFileSync(path.join(outDir, name, `${f}.rgba`), enc.displayedCells(display) ?? cells);
  }
}
encMs.sort((x, y) => x - y);
fs.writeFileSync(path.join(outDir, "encode.json"), JSON.stringify({ bytes, fitTimes: {}, display: { colors: a.colors, glyphs: a.glyphs, dither: a.dither }, hostEncodeMs: { p50: encMs[encMs.length >> 1], max: encMs.at(-1) } }));
console.log(`host encode p50 ${encMs[encMs.length >> 1].toFixed(2)} ms, max ${encMs.at(-1)!.toFixed(1)} ms (incl. LUT warm-up)`);
const py = Bun.spawnSync([path.join(ROOT, ".venv/bin/python"), "-I", path.join(import.meta.dir, "metrics.py"),
  "--dataset", a.dataset!, "--results", outDir, "--seqs", names.join(","), "--no-halfblock", "--masks", a.masks!, ...(a.sheets ? ["--sheets"] : [])], { stdout: "pipe", stderr: "pipe" });
if (py.exitCode !== 0) { console.error(py.stderr.toString()); process.exit(1); }
process.stdout.write(py.stdout.toString());
