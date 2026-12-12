#!/usr/bin/env bun
// Offline quality evaluation of the GPU glyph fitter.
//
//   bun tools/eval/run.ts --name baseline [--seqs a,b] [--simplicity X] [--hysteresis X] [--angle vulkan] [--sheets]
//                         [--downsample N] [--fx key=value,...] [--no-halfblock] [--tolerance N]
// --downsample N emulates an N-times smaller source raster (see page.ts); --fx passes experimental FitterFx options.
//
// --chafa uses the system libchafa symbols fitter with the same glyph table, host encoder and metrics.
// 1. replays every dataset sequence (.eval/frames/<seq>, made by `cli.ts capture`) through the real shader
//    in headless Chromium (tools/eval/page.ts), in order, so temporal state (hysteresis) behaves as at runtime;
// 2. diff-encodes the results with the real host encoder to measure terminal bytes/frame;
// 3. scores reconstructions against the references (tools/eval/metrics.py) -> .eval/results/<name>/summary.json
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { glyphMask } from "../../src/backends/cells";
import { OctantBackend } from "../../src/backends/octant";
import { headlessCaps } from "../../src/caps";
import { chromiumFlags } from "../../src/host";

const ROOT = path.resolve(import.meta.dir, "../..");
const { values: a } = parseArgs({
  options: {
    name: { type: "string", default: "run" },
    dataset: { type: "string", default: path.join(ROOT, ".eval/frames") },
    seqs: { type: "string" },
    simplicity: { type: "string", default: "0.0004" },
    hysteresis: { type: "string", default: "0.0008" },
    angle: { type: "string", default: "vulkan" },
    chafa: { type: "boolean" }, threads: { type: "string", default: "4" },
    sheets: { type: "boolean", default: false },
    masks: { type: "string", default: path.join(ROOT, "tools/glyphs/masks-8x16.npy") }, // coverage of every glyph index
    "extra-penalty": { type: "string" }, // extra-glyph complexity penalty scale (default: src/sdk/octant.ts)
    "extra-bias": { type: "string" },    // extra-glyph flat penalty
    downsample: { type: "string", default: "1" },
    fx: { type: "string" },
    // Display tier: the FIT pass is gated to the glyph tier, the host encodes at the colour tier, and the metrics
    // score what the terminal would show (palette colours, tier glyphs). Defaults = full capability (no gate).
    colors: { type: "string", default: "truecolor" },
    glyphs: { type: "string", default: "octant" },
    "no-halfblock": { type: "boolean", default: false },
    tolerance: { type: "string" }, // host diff tolerance; when given, metrics score what the terminal shows after it
  },
});

const extra = {
  ...(a["extra-penalty"] !== undefined ? { penalty: +a["extra-penalty"] } : {}),
  ...(a["extra-bias"] !== undefined ? { bias: +a["extra-bias"] } : {}),
};
const fx = a.fx ? Object.fromEntries(a.fx.split(",").map((kv) => { const [k, v] = kv.split("="); return [k, +v]; })) : undefined;
if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(a.name!)) throw new Error("expected a simple results name");
if (a.chafa && (a.colors !== "truecolor" || a.glyphs !== "octant" || a.downsample !== "1" ||
    !Number.isInteger(Number(a.threads)) || Number(a.threads) < 1 || Number(a.threads) > 0x7fffffff))
  throw new Error("--chafa requires truecolor octants, full input size and positive integer --threads");
const outDir = path.join(ROOT, ".eval/results", a.name!);
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const names = (a.seqs?.split(",") ?? fs.readdirSync(a.dataset!).filter((d) => fs.existsSync(path.join(a.dataset!, d, "meta.json")))).sort();
if (names.some(name => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name))) throw new Error("expected simple sequence names");
const sequences = names.map((name) => ({ ...JSON.parse(fs.readFileSync(path.join(a.dataset!, name, "meta.json"), "utf8")), name }));

const display = headlessCaps({ colors: a.colors, glyphs: a.glyphs });
const fitTimes: Record<string, unknown> = {};
if (a.chafa) {
  const { chafaFit } = await import("./chafa");
  Object.assign(fitTimes, chafaFit(sequences, a.dataset!, outDir, Number(a.threads)));
} else {
  const gpuMask = display.glyphs === "octant" || display.color === "mono" ? null : glyphMask(display.glyphs);
  const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "page.ts")], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const bundle = await built.outputs[0].text();
  let finish!: (s: string) => void;
  const finished = new Promise<string>((r) => (finish = r));

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 64 << 20,
    async fetch(req) {
      const u = new URL(req.url);
      const parts = u.pathname.split("/").filter(Boolean);
      if (u.pathname === "/") return new Response(`<!doctype html><script type="module" src="/app.js"></script>`, { headers: { "content-type": "text/html" } });
      if (u.pathname === "/app.js") return new Response(bundle, { headers: { "content-type": "text/javascript" } });
      if (u.pathname === "/meta") return Response.json({ sequences, simplicity: +a.simplicity!, hysteresis: +a.hysteresis!, extra, downsample: +a.downsample!, fx, glyphMask: gpuMask });
      if (parts[0] === "frame" && names.includes(parts[1])) {
        return new Response(Bun.file(path.join(a.dataset!, parts[1], `frame_${parts[2].padStart(4, "0")}.rgba`)));
      }
      if (parts[0] === "result" && names.includes(parts[1])) {
        fs.mkdirSync(path.join(outDir, parts[1]), { recursive: true });
        await Bun.write(path.join(outDir, parts[1], `cells_${parts[2].padStart(4, "0")}.rgba`), await req.arrayBuffer());
        return new Response("ok");
      }
      if (parts[0] === "fit-time") { fitTimes[parts[1]] = await req.json(); return new Response("ok"); }
      if (parts[0] === "done") { finish(await req.text()); return new Response("ok"); }
      if (parts[0] === "log") { finish("error: page console.error:\n" + await req.text()); return new Response("ok"); }
      return new Response("not found", { status: 404 });
    },
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tt-eval-"));
  const browser = Bun.spawn(["chromium", ...chromiumFlags(a.angle!, profile), `http://127.0.0.1:${server.port}/`], {
    stdout: "ignore", stderr: Bun.file(path.join(outDir, "chromium.log")),
  });
  const timeout = setTimeout(() => finish("error: timed out after 600 s"), 600_000);
  const status = await finished;
  clearTimeout(timeout);
  browser.kill();
  await browser.exited;
  server.stop(true);
  fs.rmSync(profile, { recursive: true, force: true });
  if (status !== "ok") { console.error(status); process.exit(1); }
}

// Terminal bytes per frame, with the real diff encoder, frames in order.
const bytes: Record<string, number[]> = {};
for (const s of sequences) {
  const tol = a.tolerance === undefined ? undefined : +a.tolerance;
  const enc = new OctantBackend(1, tol);
  await enc.reset({ cols: s.cols, rows: s.rows, top: 0, left: 0 });
  enc.setDisplay(display);
  bytes[s.name] = [];
  const shown = new Uint8Array(s.cols * 2 * s.rows * 4);
  for (let i = 0; i < s.frames; i++) {
    const file = path.join(outDir, s.name, `cells_${String(i).padStart(4, "0")}.rgba`);
    const cells = new Uint8Array(fs.readFileSync(file));
    bytes[s.name].push((await enc.render(cells, s.cols * 2, s.rows)).ansi.length);
    const tierShown = enc.displayedCells(display); // non-default tier: score what the terminal shows
    if (tierShown) { fs.renameSync(file, file.replace(/\.rgba$/, ".gpu")); fs.writeFileSync(file, tierShown); continue; }
    if (tol === undefined) continue;
    // Mirror the encoder's skip rule so the metrics see the cells the terminal keeps showing.
    const near = (p: number) => Math.abs(cells[p] - shown[p]) <= tol && Math.abs(cells[p + 1] - shown[p + 1]) <= tol && Math.abs(cells[p + 2] - shown[p + 2]) <= tol;
    for (let p = 0; p < cells.length; p += 8) {
      const same = i > 0 && cells[p + 3] === shown[p + 3] && cells[p + 7] === shown[p + 7] && near(p + 4) && ((cells[p + 3] | cells[p + 7]) === 0 || near(p));
      if (!same) shown.set(cells.subarray(p, p + 8), p);
    }
    fs.writeFileSync(file, shown);
  }
}
fs.writeFileSync(path.join(outDir, "encode.json"), JSON.stringify({ bytes, fitTimes, fitter: a.chafa ? "chafa" : "three-terminal", threads: a.chafa ? Number(a.threads) : undefined, simplicity: +a.simplicity!, hysteresis: +a.hysteresis!, downsample: +a.downsample!, fx }));

const py = Bun.spawnSync([path.join(ROOT, ".venv/bin/python"), "-I", path.join(import.meta.dir, "metrics.py"),
  "--dataset", a.dataset!, "--results", outDir, "--seqs", names.join(","), ...(a.sheets ? ["--sheets"] : []),
  ...(a.masks ? ["--masks", a.masks] : []), ...(a["no-halfblock"] ? ["--no-halfblock"] : [])], { stdout: "pipe", stderr: "pipe" });
if (py.exitCode !== 0) { console.error(py.stderr.toString()); process.exit(1); }
process.stdout.write(py.stdout.toString());
