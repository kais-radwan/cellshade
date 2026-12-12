#!/usr/bin/env bun
// Offline comparison. Read each recording once and verify both builds against
// the same fitted cells. No browser, live timing or physical terminal needed.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { GridSpec } from "../src/backends/types";
import { headlessCaps } from "../src/caps";
import { FORMAT_OCTANT_CELLS } from "../src/protocol";
import { median } from "./bench-util";
import { PacketReplay } from "./packet-replay";
import { verifyCells } from "./verify_cells";

const { values, positionals } = parseArgs({ allowPositionals: true,
  options: { baseline: { type: "string" }, out: { type: "string" },
    timings: { type: "boolean" }, "exact-ansi": { type: "boolean" } } });
if (values["exact-ansi"] && !values.baseline) throw new Error("--exact-ansi requires --baseline");
const root = path.resolve(import.meta.dir, "..");
const dumps = path.join(root, ".eval/dumps");
function recordings() {
  if (!fs.existsSync(dumps)) return [];
  return fs.readdirSync(dumps, { withFileTypes: true }).filter(d => d.isDirectory())
    .map(d => path.join(dumps, d.name)).filter(dir => {
      const file = path.join(dir, "grid.json");
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).format === FORMAT_OCTANT_CELLS;
    }).sort();
}
const dirs = positionals.length ? positionals : recordings();
if (!dirs.length) throw new Error("Supply recordings made with TT_DUMP=DIR.");

// --baseline must point to a trusted checkout. Load its native encoder,
// Fast parser and transport in place so the compiler cache is separate.
function build(dir: string) {
  const src = path.resolve(dir, "src");
  const { nativeEncoder } = require(src + "/backends/native") as typeof import("../src/backends/native");
  if (!nativeEncoder()) throw new Error("The stream comparison needs native encoders in " + dir);
  const { OctantBackend } = require(src + "/backends/octant") as typeof import("../src/backends/octant");
  const { AnsiScreen } = require(src + "/fast/screen") as typeof import("../src/fast/screen");
  const { FramePacket } = require(src + "/sdk/packet") as typeof import("../src/sdk/packet");
  const { FrameDecoder } = require(src + "/frameDecoder") as typeof import("../src/frameDecoder");
  return async (grid: GridSpec) => {
    const packet = new PacketReplay(new FramePacket(), new FrameDecoder());
    const displays = await Promise.all(["sink", "fast"].map(async terminal => {
      const encoder = new OctantBackend(1, 0);
      encoder.setDisplay({ ...headlessCaps(), terminal });
      await encoder.reset(grid);
      const screen = new AnsiScreen(grid.cols + grid.left, grid.rows + grid.top);
      return { encoder, screen, bytes: 0 };
    }));
    const output: Uint8Array[] = [];
    const encode: number[] = [], parse: number[] = [], total: number[] = [];
    return {
      async add(px: Uint8Array, i: number) {
        const decoded = packet.frame(px, { width: 2 * grid.cols, height: grid.rows });
        for (const [j, d] of displays.entries()) {
          const time = values.timings && j === 1 && i >= 2;
          const start = time ? performance.now() : 0;
          const { ansi } = await d.encoder.render(decoded, 2 * grid.cols, grid.rows);
          const middle = time ? performance.now() : 0;
          d.screen.write(ansi);
          if (time) {
            const end = performance.now();
            encode.push(middle - start);
            parse.push(end - middle);
            total.push(end - start);
          }
          d.bytes += ansi.length;
          output[j] = ansi;
          verifyCells(px, d.screen, grid);
        }
      },
      displays, output,
      timing: () => ({
        encode: +median(encode).toFixed(4), parse: +median(parse).toFixed(4), total: +median(total).toFixed(4),
      }),
      totals: () => ({ wire: packet.wireBytes, regular: displays[0].bytes, fast: displays[1].bytes }),
    };
  };
}
const current = build(root), baseline = values.baseline ? build(values.baseline) : undefined;
const results = [];
for (const dir of dirs) {
  const grid = JSON.parse(fs.readFileSync(path.join(dir, "grid.json"), "utf8"));
  if (grid.format !== FORMAT_OCTANT_CELLS || grid.width !== grid.cols * 2 || grid.height !== grid.rows)
    throw new Error("Expected a fitted octant recording in " + dir);
  const index = (name: string) => Number(name.slice(6, -4));
  const files = fs.readdirSync(dir).filter(f => /^frame_\d+\.bin$/.test(f)).sort((a, b) => index(a) - index(b));
  const frames = files.length, name = path.basename(dir);
  if (!frames) throw new Error("No frames in " + dir);
  const now = await current(grid), old = await baseline?.(grid);
  const pairs = new PacketReplay(undefined, undefined, false);
  const hash = new Bun.CryptoHasher("sha256");
  for (const [i, file] of files.entries()) {
    if (index(file) !== i) throw new Error("Gap in recording at " + file);
    const px = fs.readFileSync(path.join(dir, file));
    hash.update(px);
    try {
      pairs.frame(px, grid);
      // Alternate which build goes first. Compare while the encoders' output
      // buffers still hold this frame, outside the measured interval.
      const builds = values.timings && i % 2 ? [now, old] : [old, now];
      for (const build of builds) await build?.add(px, i);
      if (values["exact-ansi"] && old) {
        for (const [j, display] of now.displays.entries()) {
          if (Buffer.compare(old.output[j], now.output[j])) throw new Error("ANSI bytes differ");
          const a = old.displays[j].screen.cells, b = display.screen.cells;
          if (Buffer.compare(new Uint8Array(a.buffer), new Uint8Array(b.buffer))) throw new Error("Parsed screens differ");
        }
      }
    } catch (e) { throw new Error(`${name}/${file}: ${e}`); }
  }
  const before = old?.totals(), after = now.totals();
  const perFrame = (n: number) => Math.round(n / frames);
  const show = (n: number, prev?: number) => prev
    ? `${perFrame(prev)} → ${perFrame(n)} (${(100 * (n / prev - 1)).toFixed(1)}%)` : String(perFrame(n));
  const size = `${grid.cols}x${grid.rows}`;
  console.log(`${name}  ${frames} frames  ${size}  verified bytes/frame`);
  console.log(`  ${old ? "Wire" : "Pairs → wire"} ${show(after.wire, before?.wire ?? pairs.wireBytes)}  Regular ANSI ${show(after.regular, before?.regular)}  Fast ANSI ${show(after.fast, before?.fast)}`);
  const fastMedianMs = values.timings && frames > 2 ? { before: old?.timing(), after: now.timing() } : undefined;
  if (fastMedianMs) {
    const { before, after } = fastMedianMs;
    console.log(`  Fast encode + parse median, ms  ${before ? before.total.toFixed(3) + " → " : ""}${after.total.toFixed(3)}`);
  }
  results.push({ name, size, frames, fittedSha256: hash.digest("hex"), fullWire: pairs.fullBytes, pairWire: pairs.wireBytes, before, after,
    exactAnsi: values["exact-ansi"], fastMedianMs });
}
if (values.out) {
  fs.mkdirSync(path.dirname(values.out), { recursive: true });
  fs.writeFileSync(values.out, JSON.stringify({ units: "total bytes, including first frame", results }, null, 2) + "\n");
}
