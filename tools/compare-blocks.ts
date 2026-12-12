#!/usr/bin/env bun
// Apples-to-apples text encoding on the same captured game frames. Never
// include the 3D renderer, I/O, screen verification or terminal in the timer.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { nativeEncoder } from "../src/backends/native";
import { libraryPath, RasterminalBackend } from "../src/backends/rasterminal";
import { AnsiScreen } from "../src/fast/screen";
import { loadHalfFrames } from "./block-frames";
import { hostLoad, median, metadata, streamDigest } from "./bench-util";
import { verifyHalves } from "./verify_cells";

const { values: a } = parseArgs({ options: {
  dataset: { type: "string" }, repeat: { type: "string", default: "8" }, out: { type: "string" },
} });
if (!a.dataset) throw new Error("Supply --dataset DIR from three-terminal capture --raster 1x2");
const repeat = Number(a.repeat);
if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Invalid repeat count");
const { source, data, grid } = loadHalfFrames(a.dataset);
const { cols, rows, width, height, frames } = source;
const warmup = Math.min(30, Math.floor(frames / 5));
const sourceSha256 = streamDigest(data);
const native = nativeEncoder();
if (!native) throw new Error("This comparison requires the native three-terminal encoder");
const encode = native.encode_halves;
const begin = Buffer.from("\x1b[?2026h"), end = Buffer.from("\x1b[0m\x1b[?2026l");
const bracketBytes = begin.length + end.length;
const shown = new Uint8Array(rows * cols * 6);
const out = new Uint8Array(rows * cols * 55 + 4);
const engines = ["three", "rasterminal"] as const;
type Engine = typeof engines[number];

// Untimed pass. Use the same persistent ANSI parser for each stream in turn.
// It accepts only the engine's text subset, including combined truecolor SGR.
async function verify(engine: Engine) {
  const screen = new AnsiScreen(cols, rows);
  const hash = new Bun.CryptoHasher("sha256");
  const bytes: number[] = [];
  const raster = engine === "rasterminal" ? new RasterminalBackend() : null;
  try {
    await raster?.reset(grid);
    for (let i = 0; i < frames; i++) {
      const px = data[i];
      let frame: Uint8Array;
      if (raster) {
        raster.stage(px);
        frame = raster.bytes(raster.present());
      } else {
        const n = encode(px, shown, +(i > 0), rows, cols, 1, 1, 1, 0, out);
        frame = Buffer.concat([begin, out.subarray(0, n), end]);
      }
      hash.update(frame);
      bytes.push(frame.length);
      screen.write(frame);
      verifyHalves(px, screen, grid, 1, 0);
    }
  } finally { await raster?.dispose(); }
  return { sha256: hash.digest("hex"), bytes, meanBytes: Math.round(mean(bytes.slice(warmup))) };
}
const streams = { three: await verify("three"), rasterminal: await verify("rasterminal") };
const checkedPixels = width * height * frames;
console.log(cols + "x" + rows, frames, "frames verified,", checkedPixels, "RGB pixels per encoder, zero mismatches");

function mean(v: number[]) { return v.reduce((a, b) => a + b, 0) / v.length; }
function percentile(v: number[], p: number) {
  return [...v].sort((a, b) => a - b)[Math.floor(v.length * p)];
}
function stats(ns: number[]) {
  const ms = ns.slice(warmup).map(t => t / 1e6);
  return { meanMs: mean(ms), p50Ms: median(ms), p95Ms: percentile(ms, 0.95), ns };
}

// Both sides get one synchronous native call between timestamps. Rasterminal
// normally already owns the framebuffer. Leave staging out of the headline.
async function trial(engine: Engine) {
  const raster = engine === "rasterminal" ? new RasterminalBackend(true) : null;
  const loadNs: number[] = [], encodeNs: number[] = [];
  const before = hostLoad();
  try {
    await raster?.reset(grid);
    for (let i = 0; i < frames; i++) {
      const px = data[i];
      let n: number;
      if (raster) {
        const t = Bun.nanoseconds();
        raster.stage(px);
        const staged = Bun.nanoseconds();
        n = raster.present();
        encodeNs.push(Bun.nanoseconds() - staged);
        loadNs.push(staged - t);
      } else {
        const t = Bun.nanoseconds();
        n = encode(px, shown, +(i > 0), rows, cols, 1, 1, 1, 0, out);
        encodeNs.push(Bun.nanoseconds() - t);
        n += bracketBytes;
      }
      if (n !== streams[engine].bytes[i]) throw new Error(engine + " size changed on frame " + i);
    }
  } finally { await raster?.dispose(); }
  return { engine, before, after: hostLoad(), encode: stats(encodeNs), staging: raster ? stats(loadNs) : undefined };
}
const runs: Awaited<ReturnType<typeof trial>>[] = [];
for (let i = 0; i < repeat; ++i)
  for (const engine of i % 2 ? [...engines].reverse() : engines) runs.push(await trial(engine));
if (streamDigest(data) !== sourceSha256) throw new Error("Input bytes changed");
function summarize(engine: Engine) {
  const trials = runs.filter(r => r.engine === engine);
  const meanMs = median(trials.map(t => t.encode.meanMs));
  const p95Ms = median(trials.map(t => t.encode.p95Ms));
  const stagingMs = median(trials.map(t => t.staging?.meanMs ?? 0));
  console.log(engine.padEnd(14), meanMs.toFixed(3), "ms/frame, p95", p95Ms.toFixed(3),
    "ms, staging", stagingMs.toFixed(3), "ms,", streams[engine].meanBytes, "bytes/frame");
  return { meanMs, p95Ms, stagingMs, bytesPerFrame: streams[engine].meanBytes };
}
const three = summarize("three"), rasterminal = summarize("rasterminal");
const ratio = rasterminal.meanMs / three.meanMs;
const report = {
  kind: "Truecolor half-block encoding only. Median trial means in ms. Staging, disk, 3D and terminal I/O excluded.",
  host: metadata(), source, sourceSha256, checkedPixelsPerEncoder: checkedPixels, warmup, repeat,
  rasterminalCommit: fs.readFileSync(path.join(path.dirname(libraryPath), "blocks.rev"), "utf8").trim(),
  rasterminalLibrarySha256: streamDigest([fs.readFileSync(libraryPath)]),
  nativeSourceSha256: streamDigest([fs.readFileSync(path.resolve(import.meta.dir, "../src/backends/native/encode.c"))]),
  three, rasterminal, rasterminalTimeOverThree: ratio, streams, runs,
};
const output = path.resolve(a.out ?? ".logs/blocks-" + cols + "x" + rows + "-" + Date.now() + ".json");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log("Rasterminal time / three-terminal time", ratio.toFixed(3), "Report", output);
