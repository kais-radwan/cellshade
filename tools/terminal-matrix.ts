#!/usr/bin/env bun
// Run one terminal at a time. The fast in-process window is a separate reference.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { TERMINALS } from "../src/termwin";
import { buildBenchmarkScene, checkReplay, hostLoad, median, metadata, type Replay } from "./bench-util";

const { values: a } = parseArgs({ options: {
  terms: { type: "string", default: "all" }, grid: { type: "string", default: "320x80" },
  "font-size": { type: "string", default: "3" }, repeat: { type: "string" },
  glyphs: { type: "string" }, windowed: { type: "boolean" },
  out: { type: "string" }, "check-glyphs": { type: "boolean" },
  live: { type: "string" }, frames: { type: "string" }, angle: { type: "string", default: "vulkan" },
} });
const all = [...TERMINALS, "fast"];
const terms = a.terms === "all" ? all : a.terms!.split(",");
const repeat = Number(a.repeat ?? (a.live ? 1 : 5)), frames = Number(a.frames ?? 180);
const grid = a.grid!, glyphs = a.glyphs ?? (a.live ? "auto" : "octant");
if (!terms.every(t => all.includes(t)) || new Set(terms).size !== terms.length) throw new Error("expected a list of " + all.join(","));
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100 || !/^[1-9]\d*x[1-9]\d*$/.test(grid) ||
  !["octant", "halfblock", ...(a.live ? ["auto"] : [])].includes(glyphs) ||
  !Number.isFinite(Number(a["font-size"])) || !(Number(a["font-size"]) > 0))
  throw new Error("invalid grid, repeat, font size or glyph tier");
if (a.live && (!["world", "gltf", "calibration"].includes(a.live) || !Number.isSafeInteger(frames) || frames < 3 || a["check-glyphs"]))
  throw new Error("--live expects world|gltf|calibration and --frames >= 3. Use --check-glyphs with replay.");
if (!a.live && a.frames) throw new Error("--frames requires --live");
const root = path.resolve(import.meta.dir, "..");
const out = path.resolve(a.out ?? path.join(root, ".logs", "matrix-" + Date.now() + ".json"));
fs.mkdirSync(path.dirname(out), { recursive: true });
const dir = fs.mkdtempSync(path.join(path.dirname(out), "terminals-"));
const runs: Record<string, unknown> = {}, errors: Record<string, string> = {};
const report = { kind: a.live ? "live" : "ansi-replay", host: metadata(), grid, glyphs, fontSize: +a["font-size"]!,
  repeat, scene: a.live, bundleSha256: a.live ? buildBenchmarkScene(a.live) : undefined, frames: a.live ? frames : 60, runs, errors };

async function trial(term: string, index: number) {
  const file = path.join(dir, term + "-" + index + ".json");
  const args = a.live
    ? [path.join(root, "src/cli.ts"), "bench", "--angle", a.angle!, "--scene", a.live, "--backend", "octant",
       "--frames", String(frames), "--fps", "1000", "--tolerance", "0", "--pace", "off", "--sampling", "dots",
       "--sample-px", "1", "--colors", "truecolor", "--stats", file]
    : [path.join(root, "tools/termbench.ts"), "--motion", "--repeat", String(repeat), "--out", file];
  args.push("--term", term, "--font-size", a["font-size"]!, "--grid", grid, "--glyphs", glyphs);
  if (a.windowed) args.push("--windowed");
  if (a["check-glyphs"]) args.push("--check-glyphs");
  const before = hostLoad();
  const proc = Bun.spawn([process.execPath, ...args], { cwd: root, stdout: "ignore", stderr: Bun.file(file + ".stderr"),
    env: { ...process.env, TT_BENCH_BUNDLE: report.bundleSha256 },
    timeout: 180_000 + (a.live ? frames * 1000 : repeat * 30_000) });
  const status = await proc.exited;
  if (status !== 0 || !fs.existsSync(file)) {
    const log = fs.readFileSync(file + ".stderr", "utf8");
    throw new Error(log.split("\n").find(l => /^(error|Error): /.test(l)) ?? ("exit " + status));
  }
  return { ...JSON.parse(fs.readFileSync(file, "utf8")), before, after: hostLoad() };
}

let reference: Replay | undefined;
if (a.live) console.log("terminal        emitted fps    p95 ms   dropped   active color/glyph tier");
else {
  console.log("Median ms/frame over", repeat, "batches of 60 frames each at", grid, glyphs, "truecolor");
  console.log("terminal          walk     turn   cell px   fence    detected color/glyph tier");
}
for (const term of terms) {
  try {
    let version;
    if (term !== "fast") {
      if (!Bun.which(term)) throw new Error("executable missing");
      const v = spawnSync(term, [term === "xterm" ? "-version" : "--version"], { timeout: 3000, encoding: "utf8" });
      version = (v.stdout || v.stderr || "").trim().split("\n")[0];
      if (v.status !== 0) throw new Error(version || "cannot read version");
    }
    if (a.live) {
      const trials = [];
      for (let i = 0; i < repeat; i++) {
        const d = await trial(term, i);
        if (d.sink || d.errors.length || d.grid !== grid || d.frames.emitted !== frames || d.pacing.enabled ||
            d.tolerance.p99 !== 0 || !d.emittedFps || d.display.color !== "truecolor" ||
            (glyphs !== "auto" && d.display.glyphs !== glyphs)) throw new Error("live settings or frame count mismatch");
        trials.push(d);
      }
      const fps = median(trials.map(d => d.emittedFps)), p95 = median(trials.map(d => d.ms.captureToTerminal.p95));
      const drops = trials.reduce((n, d) => n + d.frames.droppedNewestWins + d.frames.staleGeneration, 0);
      const tiers = new Set(trials.map(d => d.display.color + "/" + d.display.glyphs));
      if (tiers.size !== 1) throw new Error("tier changed across trials");
      runs[term] = { version, fps, p95, drops, trials };
      console.log(term.padEnd(14), fps.toFixed(1).padStart(11), p95.toFixed(2).padStart(9), String(drops).padStart(9), " ", ...tiers);
    } else {
      const d = await trial(term, 0);
      checkReplay(d, reference, grid, glyphs, repeat);
      reference ??= d;
      runs[term] = { ...d, version };
      const times = (d as Replay).results.map(r => median(r.samplesMs).toFixed(3).padStart(8));
      const tier = d.probe ? d.probe.color + "/" + d.probe.glyphs : "dedicated window";
      const visual = d.swatch ? "  patterns " + d.swatch.matched + "/256, halves " + d.swatch.halves + "/2" : "";
      console.log(term.padEnd(14), ...times, (d.swatch?.cellPx ?? d.cellPx).padStart(8), " ", d.fence.padEnd(8), tier + visual);
    }
  } catch (err) {
    errors[term] = String(err);
    console.error(term, errors[term], "see", dir);
  }
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
}
console.log("Report", out);
if (Object.keys(errors).length) process.exitCode = 1;
