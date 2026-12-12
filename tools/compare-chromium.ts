#!/usr/bin/env bun
// Two live runs, one browser and one scene. The baseline never connects to
// Cellshade. The other run goes all the way through ANSI and the Fast window.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { benchmarkBundle, chromiumFlags, sceneAsset } from "../src/host";
import { riverParams, riverPath, riverSource } from "../src/river";
import { buildBenchmarkScene, hostLoad, metadata, streamDigest } from "./bench-util";
import { browserTiming, checkFast, comparePair, summarizePairs, type BrowserConfig, type BrowserSample, type FastSample } from "./chromium-bench";

const root = path.resolve(import.meta.dir, "..");
const { values: a } = parseArgs({ options: {
  scene: { type: "string", multiple: true }, html: { type: "string" }, param: { type: "string", multiple: true },
  seconds: { type: "string", default: "12" }, warmup: { type: "string", default: "4" },
  repeat: { type: "string", default: "2" }, angle: { type: "string", default: "vulkan" },
  "font-size": { type: "string", default: "1" }, "max-loss": { type: "string" }, "max-added-ms": { type: "string" },
  "max-capture-ms": { type: "string" },
  out: { type: "string" }, help: { type: "boolean" },
} });
if (a.help) {
  console.log(`bun run bench:chromium [--scene world|river|gltf|...] [--param key=value] [--html PATH]
  --scene NAME       repeat for multiple scenes (default world and river)
  --angle NAME       same ANGLE driver on both sides (default vulkan)
  --font-size N      Fast cell size, 1, 1.5 or 2 (default 1)
  --seconds N        timed seconds per side (default 12)
  --warmup N         seconds after first ready frame (default 4)
  --repeat N         pairs per scene, order alternates (default 2)
  --max-added-ms MS  optionally fail if any median paired frame interval increase exceeds MS
  --max-capture-ms MS  fail if median Fast capture-to-terminal p50 exceeds MS
  --max-loss PCT     optionally fail if any median paired FPS loss exceeds PCT
  --out FILE         JSON with every pair (default .logs/chromium-<time>.json)`);
  process.exit(0);
}

const seconds = Number(a.seconds), warmup = Number(a.warmup), repeat = Number(a.repeat);
const size = Number(a["font-size"]), angle = a.angle!, limit = Number(a["max-loss"] ?? 100);
function budget(key: "max-added-ms" | "max-capture-ms") {
  const value = a[key];
  if (value === undefined) return;
  if (!value.trim() || !Number.isFinite(+value) || +value < 0) throw new Error("Expected a nonnegative --" + key);
  return +value;
}
const addedLimit = budget("max-added-ms"), captureLimit = budget("max-capture-ms");
const scenes = a.scene ?? (a.html ? ["river"] : ["world", "river"]);
if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(warmup) || warmup < 0 ||
    !Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Expected positive --seconds and integer --repeat, nonnegative --warmup");
if (![1, 1.5, 2].includes(size) || !Number.isFinite(limit) || limit < 0 || limit > 100)
  throw new Error("Use --font-size 1, 1.5 or 2 and --max-loss between 0 and 100");
if (scenes.some(s => !/^[\w-]+$/.test(s) || !fs.existsSync(path.join(root, "examples", s, "main.ts"))) ||
    (a.html && !scenes.includes("river"))) throw new Error("Expected a local example scene. --html requires --scene river");
const provided = Object.fromEntries((a.param ?? []).map(p => {
  const i = p.indexOf("=");
  if (i < 1 || ["token", "compareChromium"].includes(p.slice(0, i))) throw new Error("Expected a scene parameter key=value");
  return [p.slice(0, i), p.slice(i + 1)];
}));
if (scenes.includes("river") && (provided.loop || (provided.msaa !== undefined && !["0", "4"].includes(provided.msaa)) ||
    (provided.hour !== undefined && (!provided.hour || !(+provided.hour >= 0 && +provided.hour < 24)))))
  throw new Error("River uses its own loop, hour in [0,24) and msaa 0 or 4");

const out = path.resolve(a.out ?? path.join(root, ".logs", "chromium-" + Date.now() + ".json"));
if (!process.env.TT_BENCH_DISPLAY) {
  // Keep both sides on one private, fixed-size display, away from desktop input.
  const child = Bun.spawn([path.join(root, "scripts/bench-headless.sh"), process.execPath, import.meta.path,
    ...process.argv.slice(2)], { stdio: ["ignore", "inherit", "inherit"] });
  process.exit(await child.exited);
}
const logDir = path.join(root, ".logs", "chromium-" + process.pid);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.mkdirSync(logDir, { recursive: true });
const observer = await Bun.build({ entrypoints: [path.join(import.meta.dir, "chromium-page.ts")], target: "browser" });
if (!observer.success) throw new Error(observer.logs.join("\n"));
const page = await observer.outputs[0].text();
const width = Math.floor(1920 / (2 * size)) * 2;
const height = Math.floor((1080 - 16) / (4 * size)) * 4;

async function standalone(cfg: BrowserConfig, source: string): Promise<BrowserSample> {
  const result = Promise.withResolvers<BrowserSample>();
  const prefix = "/" + crypto.randomUUID() + "/";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 4 << 20,
    async fetch(req) {
      const u = new URL(req.url);
      if (!u.pathname.startsWith(prefix))
        return (!cfg.html && sceneAsset(u.pathname)) || new Response("missing", { status: 404 });
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" } });
      const js = (body: string) => new Response(body, { headers: { "content-type": "text/javascript" } });
      switch (u.pathname.slice(prefix.length)) {
        case "": return html('<!doctype html><style>body{margin:0}iframe{border:0;display:block}</style><script type="module" src="observer.js"></script><body>');
        case "observer.js": return js(page);
        case "config": return Response.json(cfg);
        case "scene": {
          if (!cfg.html) return html('<!doctype html><style>body{margin:0;overflow:hidden}canvas{display:block}</style><script type="module" src="app.js"></script>');
          const response = html(source);
          response.headers.set("content-security-policy", "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self' data: blob:");
          return response;
        }
        case "app.js": if (!cfg.html) return js(source); break;
        case "result": if (req.method === "POST") {
          const data = await req.json() as BrowserSample & { error?: string };
          if (data.error) result.reject(new Error(data.error));
          else result.resolve(data);
          return new Response("OK");
        }
      }
      return new Response("missing", { status: 404 });
    },
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cellshade-direct-"));
  const timer = setTimeout(() => result.reject(new Error("No complete standalone run. Check " + logDir)),
    120_000 + cfg.warmupMs + cfg.durationMs);
  let proc: Bun.Subprocess | undefined;
  try {
    proc = Bun.spawn(["chromium", ...chromiumFlags(angle, profile, true), `http://127.0.0.1:${server.port}${prefix}`],
      { stdout: "ignore", stderr: Bun.file(path.join(logDir, "standalone.log")) });
    void proc.exited.then(code => result.reject(new Error("Standalone Chromium exited with code " + code)));
    const sample = await result.promise;
    browserTiming(sample, cfg);
    return sample;
  } finally {
    clearTimeout(timer);
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      const force = setTimeout(() => proc?.kill("SIGKILL"), 2000);
      await proc.exited;
      clearTimeout(force);
    }
    server.stop(true);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function terminal(scene: string, cfg: BrowserConfig, hash: string, htmlFile?: string) {
  const { Session } = require("../src/session") as typeof import("../src/session");
  const session = new Session({
    backends: ["octant"], scene, htmlFile, angle, pageParams: cfg.params, sink: false,
    fastWindow: { fontSize: size, windowed: false }, colors: "truecolor", displayGlyphs: "octant",
    glyphs: "octants", threads: 1, tolerance: 0, ss: 1, simplicity: 0.0004, hysteresis: 0.0008,
    sampling: "dots", samplePx: 1, pace: false, autopilot: true, fps: 120, seconds, logDir,
    compare: { warmupMs: cfg.warmupMs, bundle: htmlFile ? undefined : hash },
  });
  const sample = await session.run() as unknown as FastSample;
  if (sample.errors.length) throw new Error(sample.errors.join("\n"));
  checkFast(sample, cfg, hash);
  return sample;
}

type Trial = { order: string[]; load: ReturnType<typeof hostLoad>[]; browser: BrowserSample;
  fast: FastSample; pair: ReturnType<typeof comparePair> };
const results: { scene: string; cfg: BrowserConfig; hash: string; runs: Trial[]; summary: ReturnType<typeof summarizePairs> | null }[] = [];
const environment = { ...metadata(), depthOverride: process.env.TT_DEPTH };
const save = () => fs.writeFileSync(out, JSON.stringify({ environment, angle, size, seconds, warmup, repeat, results }, null, 2) + "\n");
console.log("Chromium vs Fast at", width + "x" + height, "on", angle, "→", out);
function score(p: { intervalGapMs: number; retentionPct: number; lossPct: number }) {
  return `${p.intervalGapMs.toFixed(2)} ms added/frame, ${p.retentionPct.toFixed(2)}% FPS retained (${p.lossPct.toFixed(2)}% loss)`;
}
function rate(intervalMs: number, fps: number) {
  return `${intervalMs.toFixed(2)} ms (${fps.toFixed(2)} FPS)`;
}
for (const scene of scenes) {
  const htmlFile = scene === "river" ? riverPath(a.html) : undefined;
  const cfg: BrowserConfig = {
    width, height, durationMs: seconds * 1000, warmupMs: warmup * 1000, html: !!htmlFile,
    params: htmlFile ? riverParams({ hour: "17.8", ...provided }, a.html) : { compareChromium: "1", ...provided },
  };
  const html = htmlFile && riverSource(htmlFile);
  const hash = html ? streamDigest([Buffer.from(html)]) : buildBenchmarkScene(scene);
  const source = html || benchmarkBundle(hash);
  const runs: Trial[] = [];
  const pairs: ReturnType<typeof comparePair>[] = [];
  const result = { scene, cfg, hash, runs, summary: null as ReturnType<typeof summarizePairs> | null };
  results.push(result);
  for (let i = 0; i < repeat; i++) {
    const order = i % 2 ? ["fast", "chromium"] : ["chromium", "fast"];
    let browser!: BrowserSample, fast!: FastSample;
    const load = [hostLoad()];
    for (const side of order) {
      console.log(`${scene}  ${i + 1}/${repeat}  ${side}`);
      if (side === "chromium") browser = await standalone(cfg, source);
      else fast = await terminal(scene, cfg, hash, htmlFile);
      load.push(hostLoad());
    }
    const pair = comparePair(browser, fast, cfg, hash);
    if (pair.nearCap) console.warn("Fast is within 5% of its 120 FPS cap. The gap can include pacing at this rate.");
    if (load.some(x => x.acOnline !== load[0].acOnline))
      console.warn("Power source changed during the comparison. Repeat under consistent conditions.");
    pairs.push(pair);
    runs.push({ order, load, browser, fast, pair });
    save();
    const pressure = fast.workload.cpuPressurePercent;
    const transport = fast.transport.workerPack ? "worker pack + send" : fast.transport.frameWorker ? "worker send" : "direct";
    const latency = fast.ms.captureToTerminal;
    console.log(`  ${score(pair)}\n  Chromium ${rate(pair.browser.intervalMs, pair.browser.fps)}, Fast ${rate(pair.fast.intervalMs, pair.fast.fps)}, ${transport}, ${pair.dropped} dropped` +
      `\n  Capture to terminal p50 ${latency.p50} ms, p95 ${latency.p95} ms, ${fast.transport.gpuBytesPerFrame} GPU bytes/frame` +
      (pressure == null ? "" : `, ${pressure}% CPU pressure during Fast`));
  }
  const s = result.summary = summarizePairs(pairs);
  save();
  console.log(`${scene} medians   ${score(s)}\n  Chromium ${rate(s.chromiumIntervalMs, s.chromiumFps)}, Fast ${rate(s.fastIntervalMs, s.fastFps)}, capture p50 ${s.captureP50Ms} ms, p95 ${s.captureP95Ms} ms`);
  if (captureLimit !== undefined && s.captureP50Ms > captureLimit) {
    console.error(`${scene} exceeds the requested ${captureLimit} ms capture-to-terminal p50 budget`);
    process.exitCode = 1;
  }
  if (addedLimit !== undefined && s.intervalGapMs > addedLimit) {
    console.error(`${scene} exceeds the requested ${addedLimit} ms/frame budget`);
    process.exitCode = 1;
  }
  if (s.lossPct > limit) {
    console.error(`${scene} exceeds the requested ${limit}% loss budget`);
    process.exitCode = 1;
  }
}
