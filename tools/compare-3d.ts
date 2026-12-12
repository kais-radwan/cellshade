#!/usr/bin/env bun
// Same GLB, camera path, raster, frame count and truecolor half-block output. No PTY or display.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MAX_FRAME_PIXELS } from "../src/protocol";
import { buildBenchmarkScene, hostLoad, median, metadata, parseRasterminal, streamDigest } from "./bench-util";

const { values: a } = parseArgs({ options: {
  rasterminal: { type: "string" }, ratatui: { type: "boolean" }, xre: { type: "boolean" }, model: { type: "string" },
  grid: { type: "string", default: "320x80" }, frames: { type: "string", default: "300" },
  repeat: { type: "string", default: "5" }, angle: { type: "string", default: "vulkan" },
  out: { type: "string" }, reference: { type: "boolean" }, octant: { type: "boolean" },
} });
const root = path.resolve(import.meta.dir, "..");
const exe = a.rasterminal ? path.resolve(a.rasterminal) : path.join(root, ".cache/bench/build/rasterminal");
const rust = path.join(root, ".cache/bench/ratatui-3d-0.1.0/target/release/examples/termbench");
const xre = path.join(root, ".cache/bench/xre/target/release/examples/termbench");
if (a.ratatui && !fs.existsSync(rust)) throw new Error("run scripts/setup-bench.sh ratatui first");
if (a.xre && !fs.existsSync(xre)) throw new Error("run scripts/setup-bench.sh xre first");
if (!exe || !fs.existsSync(exe)) throw new Error("supply --rasterminal PATH (build instructions in BENCHMARKS.md)");
const frames = Number(a.frames), repeat = Number(a.repeat), grid = a.grid!;
const knot = a.ratatui || a.xre;
const model = a.model ?? (knot ? "benchmark-knot.glb" : "LittlestTokyo.glb");
if (knot && model !== "benchmark-knot.glb") throw new Error("Rust adapters require benchmark-knot.glb");
if (!/^[1-9]\d*x[1-9]\d*$/.test(grid) || !Number.isSafeInteger(frames) || frames < 2 || !Number.isSafeInteger(repeat) || repeat < 1)
  throw new Error("expected --grid COLSxROWS, --frames >= 2 and --repeat >= 1");
if (!/^[\w.-]+\.glb$/i.test(model)) throw new Error("expected a GLB file name in .eval/assets");
const asset = path.join(root, ".eval/assets", model);
const [cols, rows] = grid.split("x").map(Number), raster = cols + "x" + rows * 2;
if (cols > 65535 || rows > 65535 || cols * rows * (a.octant ? 8 : 2) > MAX_FRAME_PIXELS) throw new Error("grid too large");
const octantRaster = cols * 2 + "x" + rows * 4;
const raw = ".cache/bench/knot-xre.bin";
const rawData = a.xre ? fs.readFileSync(path.join(root, raw)) : undefined;
const glb = fs.readFileSync(asset);
if (rawData && !rawData.subarray(48).equals(glb.subarray(28 + glb.readUInt32LE(12))))
  throw new Error("xRenderEngine mesh differs from GLB, rerun bun tools/bench-knot.ts");
const warmup = Math.min(30, Math.floor(frames / 5));
const out = path.resolve(a.out ?? path.join(root, ".logs", "turntable-" + Date.now() + ".json"));
fs.mkdirSync(path.dirname(out), { recursive: true });
const runs: { engine: string; ms: number; log: unknown; before: ReturnType<typeof hostLoad>; after: ReturnType<typeof hostLoad> }[] = [];
const base = ["src/cli.ts", "bench", "--angle", a.angle!, "--sink", "--scene", "turntable", "--param", "model=" + model,
  "--colors", "truecolor", "--tolerance", "0", "--pace", "off", "--grid", grid, "--frames", String(frames), "--fps", "1000"];
const args = {
  three: [...base, "--backend", "half-block", "--ss", "1", "--glyphs", "halfblock"],
  octant: a.octant ? [...base, "--backend", "octant", "--glyphs", "octant", "--sampling", "dots", "--sample-px", "1"] : undefined,
  rasterminal: ["--bench", String(frames - warmup), "--bench-warmup", String(warmup), "--bench-size", raster,
    "--graphics", "blocks", "--bench-graphics", "blocks", "--color", "truecolor",
    "--pitch", "0", "--yaw", "0", "--lighting", "flat", "--no-ao", ".eval/assets/" + model],
  ratatui: a.ratatui ? [".eval/assets/" + model, String(cols), String(rows), String(frames)] : undefined,
  xre: a.xre ? [raw, String(cols), String(rows), String(frames)] : undefined,
};
const report = { kind: "3D to ANSI, including warmup, no terminal", host: metadata(), grid, raster, frames, repeat,
  bundleSha256: buildBenchmarkScene("turntable"),
  octantReferenceRaster: a.octant ? octantRaster : undefined,
  ratatuiSha256: a.ratatui ? streamDigest([fs.readFileSync(rust)]) : undefined,
  xreSha256: a.xre ? streamDigest([fs.readFileSync(xre)]) : undefined,
  xreInputSha256: rawData ? streamDigest([rawData]) : undefined,
  model, modelSha256: streamDigest([glb]), rasterminalSha256: streamDigest([fs.readFileSync(exe)]), args, runs };
const engines = ["three", "rasterminal", ...(a.ratatui ? ["ratatui"] : []), ...(a.xre ? ["xre"] : []),
  ...(a.reference ? ["three-js"] : []), ...(a.octant ? ["three-octant"] : [])];
for (let i = 0; i < repeat; i++) {
  const first = i % engines.length;
  for (const engine of [...engines.slice(first), ...engines.slice(0, first)]) {
    const octant = engine === "three-octant";
    const three = engine === "three" || engine === "three-js" || octant;
    const command = three ? [process.execPath, ...(octant ? args.octant! : args.three)] : engine === "ratatui"
      ? [rust, ...args.ratatui!] : engine === "xre" ? [xre, ...args.xre!] : [exe, ...args.rasterminal];
    const before = hostLoad();
    const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 60_000 + frames * 100,
      env: { ...process.env, NO_COLOR: undefined, TT_BENCH_BUNDLE: three ? report.bundleSha256 : undefined,
        TT_NATIVE: engine === "three-js" ? "0" : process.env.TT_NATIVE } });
    const stderr = result.stderr.toString();
    if (result.exitCode !== 0) throw new Error(engine + " trial " + (i + 1) + " failed (" +
      (result.signalCode ?? result.exitCode) + "): " + stderr + result.stdout.toString());
    const log = engine === "rasterminal" ? stderr : JSON.parse(result.stdout.toString());
    if (three && (log.grid !== grid || log.capture !== (octant ? octantRaster : raster) || log.frames.emitted !== frames ||
        log.frames.droppedNewestWins || log.frames.staleGeneration || log.errors.length ||
        log.display.color !== "truecolor" || log.display.glyphs !== (octant ? "octant" : "halfblock") || log.pacing.enabled ||
        log.tolerance.p99 !== 0 || !log.sink || !(log.bytesPerFrame.p50 > 0)))
      throw new Error("incomplete turntable run: " + result.stdout.toString());
    if (a.reference && engine === "three" && log.workload.nativeEncoder !== "native")
      throw new Error("reference comparison requires the native encoder");
    if ((engine === "ratatui" || engine === "xre") && (log.mode !== "blocks" || log.frames !== frames || log.cells !== cols * rows ||
        log.triangles !== 16384 || !(log.colors >= 4))) throw new Error("incomplete " + engine + " run");
    const ms = three ? log.workload.allFramesMs : engine === "rasterminal" ? parseRasterminal(stderr, raster, frames) : log.ms;
    if (!Number.isFinite(ms) || ms <= 0) throw new Error("missing render + encode timing");
    runs.push({ engine, ms, log, before, after: hostLoad() });
    console.log(engine, "trial", i + 1, (ms / frames).toFixed(3), "ms/frame");
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  }
}
for (const engine of new Set(runs.map(r => r.engine))) {
  const ms = median(runs.filter(r => r.engine === engine).map(r => r.ms)) / frames;
  console.log(engine, "median", ms.toFixed(3), "ms/frame,", (1000 / ms).toFixed(1), "frames/s",
    engine === "three-octant" ? "(separate 2x4 reference, " + octantRaster + ")" : "(1x2 blocks)");
}
console.log("Report", out);
