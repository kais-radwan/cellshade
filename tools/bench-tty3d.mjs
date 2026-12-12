#!/usr/bin/env node
// An independent reference. tty-3d hardcodes 45° and its own lighting and
// framing, so it doesn't belong in the matched 60° turntable ranking.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ColorMode, createRenderer, loadModel } from "../.cache/bench/tty-3d/src/index.js";

const { values } = parseArgs({ options: {
  grid: { type: "string", default: "320x80" }, frames: { type: "string", default: "300" },
  repeat: { type: "string", default: "6" },
} });
const { grid } = values, frames = Number(values.frames), repeat = Number(values.repeat);
const [width, height] = grid.split("x").map(Number);
if (!/^[1-9]\d*x[1-9]\d*$/.test(grid) || width < 2 || height < 2 || width * height * 2 > 4096 * 2304 ||
    !Number.isSafeInteger(frames) || frames < 2 || !Number.isSafeInteger(repeat) || repeat < 1)
  throw new Error("invalid grid, frame or trial count");
const bytes = readFileSync(new URL("../.eval/assets/benchmark-knot.glb", import.meta.url));
const model = await loadModel(bytes);
if (model.triangleCount !== 16384) throw new Error("expected the shared knot");
const runs = [];
for (let trial = 0; trial < repeat; trial++) {
  const renderer = createRenderer(model, { width, height, mode: ColorMode.TRUECOLOR,
    animation: false, pitch: 0, spin: 0.8, background: [0, 0, 0] });
  let total = 0, first;
  const start = performance.now();
  for (let i = 1; i <= frames; i++) {
    const ansi = Buffer.from(renderer.frame(i / 60));
    total += ansi.length;
    first ??= ansi;
  }
  const ms = performance.now() - start;
  const text = first.toString("utf8");
  const colors = new Set(text.match(/(?:38|48);2;\d+;\d+;\d+/g));
  if (colors.size < 8 || text.replace(/\x1b\[[;0-9]+m/g, "") !== Array(height).fill("▀".repeat(width)).join("\n"))
    throw new Error("expected a full truecolor half-block frame");
  runs.push({ ms, bytes: total, firstFrameSha256: createHash("sha256").update(first).digest("hex") });
}
const times = runs.map(r => r.ms).sort((a, b) => a - b);
const median = (times[(repeat - 1) >> 1] + times[repeat >> 1]) / 2;
console.log(JSON.stringify({ engine: "@three-ws/tty-3d 0.1.0", node: process.version, grid, frames, repeat,
  modelSha256: createHash("sha256").update(bytes).digest("hex"), fov: 45, mode: "truecolor blocks",
  fps: frames * 1000 / median, runs }, null, 2));
