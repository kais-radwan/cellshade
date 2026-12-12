#!/usr/bin/env bun
// Cellshade command-line entry point.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { BackendName } from "./session";
import type { Sampling } from "./backends/octant";
import { riverParams, riverPath } from "./river";
import { softwareRenderer } from "./protocol";

// Load the host synchronously. Bun 1.3.8 intermittently stalls one of its
// parallel module loaders before main() on repeated cold CLI launches.
const { Session } = require("./session") as typeof import("./session");
const ROOT = path.resolve(import.meta.dir, "..");
const BACKENDS: BackendName[] = ["octant", "half-block", "glyph-fit", "aniterm", "rasterminal"];

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    backend: { type: "string", default: "octant,half-block" },
    scene: { type: "string" },
    html: { type: "string" },
    fps: { type: "string", default: "60" },
    grid: { type: "string" },
    "max-cols": { type: "string" },
    angle: { type: "string", default: "default" },
    glyphs: { type: "string", default: "auto" },
    colors: { type: "string", default: "auto" },
    pace: { type: "string", default: "off" },
    dither: { type: "string", default: "auto" },
    threads: { type: "string", default: "4" },
    tolerance: { type: "string", default: "0" },
    ss: { type: "string" },
    simplicity: { type: "string", default: "0.0004" },
    "sample-px": { type: "string", default: "auto" },
    sampling: { type: "string", default: "auto" },
    raster: { type: "string", default: "8x16" },
    frames: { type: "string" },
    out: { type: "string" },
    param: { type: "string", multiple: true }, // scene URL parameters, key=value
    hysteresis: { type: "string", default: "0.0008" },
    seconds: { type: "string" },
    sink: { type: "boolean", default: false },
    autopilot: { type: "boolean", default: false },
    stats: { type: "string" },
    "font-size": { type: "string" }, // run in a fresh window at this font size (src/termwin.ts)
    term: { type: "string" },        // ... of this terminal emulator
    windowed: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const cmd = positionals[0] ?? "demo";
const usage = `Cellshade — live Three.js scenes in the terminal with Unicode and ANSI colour

  cellshade demo [--scene world|calibration|gltf|turntable|river] [--autopilot]
  cellshade bench                Compare standalone Chromium with Fast on a private display
  cellshade bench --scene NAME   Measure a single Cellshade session with the options below
  cellshade doctor                Show terminal capabilities and Chromium renderers
  cellshade serve [--scene world] Print a local URL for the browser view
  cellshade capture --out DIR [--scene world] [--grid 160x40] [--raster 8x16] [--frames 24]

From a checkout, run "bun run cellshade" followed by the command and options.
"bun run bench:chromium --help" lists paired benchmark options.

Examples
  cellshade demo --term fast --font-size 1.5 --angle vulkan
  cellshade demo --scene gltf --param model=LittlestTokyo.glb --autopilot
  cellshade demo --scene river --param hour=17.8
  cellshade bench --backend octant --frames 180 --sink

Scenes and timing
  --scene NAME        Defaults to the courtyard (world). Models go in .eval/assets/.
  --html PATH         Override the bundled River game with another 3d-scene build
  --param KEY=VALUE   Scene parameter, repeatable
  --autopilot         Scripted camera (automatic in bench)
  --fps N             Frame cap, default 60
  --frames N          In bench, wait for assets and advance 1/60 s per emitted frame
  --angle default|gl|vulkan

Display
  --backend LIST      Cycle with b, default octant,half-block
                      Optional glyph-fit and aniterm need scripts/setup.sh
                      Optional rasterminal needs scripts/setup-bench.sh blocks
  --colors auto|truecolor|256|16|8|mono
  --glyphs auto|octant|legacy13|quadrant|halfblock|ascii
                      Worker tiers include blocks, sextants, octants and full
  --pace off|auto     Off by default. Auto trades colour and resolution for speed.
  --tolerance N       Default 0 preserves the fitted colours in truecolor mode
  --dither auto|on|off   --grid COLSxROWS   --max-cols N
  --sampling auto|fine|dots   --sample-px N|auto   --simplicity X   --hysteresis X
  --ss N              Half-block supersampling
  --threads N         PyTorch CPU threads

Windows
  --term fast [--font-size N] [--windowed]    Built-in ANSI viewer, default size 1
  --term ghostty|alacritty|kitty|foot|wezterm|xfce4-terminal|xterm
  --font-size N       Opens a fresh window. Fast uses size 1 for 2x4 px cells.
  --windowed          Skip fullscreen where supported

Courtyard controls
  WASD move, Shift run, drag or arrows look, b cycle backends, p pause, i HUD,
  r repaint, q/Esc quit. In Fast, use +/- to zoom and F11 for fullscreen.`;

if (a.help) { console.log(usage); process.exit(0); }

function parseGrid(s?: string) {
  if (!s) return undefined;
  const m = /^(\d+)x(\d+)$/.exec(s);
  if (!m) throw new Error(`--grid must look like 160x45, got ${s}`);
  return { cols: +m[1], rows: +m[2] };
}

const WORKER_TIERS = ["blocks", "sextants", "octants", "full"];
/** The Python worker's glyph tier for a --glyphs value (display tiers map onto the worker's names). */
function workerGlyphs(g: string): string {
  if (WORKER_TIERS.includes(g)) return g;
  return g === "auto" || g === "octant" ? "octants" : g === "legacy13" ? "sextants" : "blocks";
}

async function doctor() {
  const { $ } = await import("bun");
  if (process.stdout.isTTY && process.stdin.isTTY) {
    // Probe exactly as the demo does, then show what renders at each tier.
    const { isLegacyTerm, leaveRawMode, parseReplies, probeSequence, queryTerminal, resolveCaps } = await import("./caps");
    const { swatch } = await import("./doctor");
    const env = process.env;
    const t0 = performance.now();
    const raw = await queryTerminal(probeSequence(isLegacyTerm(env), env.TMUX ? "tmux" : env.STY ? "screen" : ""), 600).finally(leaveRawMode);
    const ms = performance.now() - t0;
    const r = parseReplies(raw);
    const d = resolveCaps(env, r, { colors: a.colors, glyphs: a.glyphs });
    if (!r.answered) d.reasons.push(`no DA1 reply within ${Math.round(ms)} ms`);
    else d.reasons.push(`probe replies in ${Math.round(ms)} ms${r.xtversion ? `; XTVERSION ${JSON.stringify(r.xtversion)}` : ""}${r.da2 ? `; DA2 ${r.da2.join(";")}` : ""}${r.sgrRoundTrip ? `; DECRQSS ${r.sgrRoundTrip}` : ""}`);
    process.stdout.write("\r\x1b[K" + swatch(d, process.stdout.rows || 24));
  }
  const out: Record<string, unknown> = {};
  out.terminal = { TERM: process.env.TERM, TERM_PROGRAM: process.env.TERM_PROGRAM, COLORTERM: process.env.COLORTERM, tty: !!process.stdout.isTTY,
    size: process.stdout.isTTY ? `${process.stdout.columns}x${process.stdout.rows}` : null };
  const py = path.join(ROOT, ".venv/bin/python");
  out.python = fs.existsSync(py) ? (await $`${py} -I -c ${"import json,torch;from aniterm.glyphs import detect_glyph_tier;from aniterm.ansi import c_encoder_available as c;print(json.dumps(dict(torch=torch.__version__,cuda=torch.cuda.is_available(),glyph_tier=detect_glyph_tier(),c_ansi_encoder=c())))"}`.quiet().nothrow()).stdout.toString().trim() : "missing .venv (see README)";
  out.nvidia = (await $`nvidia-smi --query-gpu=name,driver_version --format=csv,noheader`.quiet().nothrow()).stdout.toString().trim() || "no NVIDIA GPU / driver found: aniterm runs on CPU";
  const probe = path.join(os.tmpdir(), `tt-probe-${process.pid}.html`);
  fs.writeFileSync(probe, `<script>const g=document.createElement('canvas').getContext('webgl2');const e=g&&g.getExtension('WEBGL_debug_renderer_info');document.documentElement.setAttribute('data-r',(g?(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):g.getParameter(g.RENDERER)):'no webgl2'))</script>`);
  for (const angle of ["default", "vulkan"]) {
    const extra = angle === "vulkan" ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : [];
    const dom = (await $`chromium --headless=new --ignore-gpu-blocklist --enable-gpu ${extra} --dump-dom file://${probe}`.quiet().nothrow()).stdout.toString();
    const gl = /data-r="([^"]*)"/.exec(dom)?.[1] ?? "chromium failed";
    out[`chromium_${angle}`] = softwareRenderer(gl) ? `SOFTWARE RENDERING: ${gl}` : gl;
  }
  fs.rmSync(probe, { force: true });
  console.log(JSON.stringify(out, null, 2));
}

type DemoRun = {
  emittedFps: number; grid: string; capture: string; backend: string;
  ms: { captureToTerminal: { p50: number | null }; write: { p50: number | null } };
};
type DemoStats = DemoRun & {
  frames: { emitted: number };
  runs?: (DemoRun & { frames: number; cellPx: { w: number; h: number } | null })[];
  errors: string[]; inputToWriteProxyMs: { p95: number } | null; terminal: { cellPx: { w: number; h: number } | null } | null;
};
function printSummary(s: DemoStats) {
  for (const r of s.runs ?? [{ ...s, frames: s.frames.emitted, cellPx: s.terminal?.cellPx }]) {
    const fps = r.frames < 2 ? "too few frames for FPS" : `${r.emittedFps} emitted fps`;
    const px = r.cellPx ? ` of ${r.cellPx.w}x${r.cellPx.h} px` : "";
    console.log(`cellshade: ${r.backend} at ${r.grid} cells${px}, ${r.capture} game px, ${fps}, ` +
      `write p50 ${r.ms.write.p50} ms, capture->terminal p50 ${r.ms.captureToTerminal.p50} ms, ${r.frames} frames`);
  }
  if (s.inputToWriteProxyMs) console.log(`input->write p95 ${s.inputToWriteProxyMs.p95} ms (software proxy)`);
  if (s.terminal && !s.terminal.cellPx) console.log("cell size not reported (assuming 1:2)");
  if (s.errors.length) console.error("errors:\n" + s.errors.join("\n"));
}

/** --font-size / --term: run this same command in a fresh window (src/termwin.ts), then report here. */
async function relaunchInWindow() {
  const { runInWindow, stripWindowArgs } = await import("./termwin");
  const args = stripWindowArgs(process.argv.slice(2));
  const statsFile = a.stats ?? path.join(os.tmpdir(), `tt-stats-${process.pid}.json`);
  if (!a.stats && cmd !== "doctor") args.push("--stats", statsFile);
  fs.rmSync(statsFile, { force: true });
  const code = await runInWindow([process.execPath, path.join(import.meta.dir, "cli.ts"), ...args], {
    term: a.term, fontSize: a["font-size"] ? +a["font-size"] : undefined, windowed: a.windowed,
    hold: cmd === "doctor", env: { TT_IN_WINDOW: "1" }, // doctor's report is only on screen: keep the window open
  });
  if (cmd !== "doctor") {
    if (!fs.existsSync(statsFile)) { console.error(`cellshade: the window closed without writing stats (exit ${code})`); process.exit(1); }
    const stats = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    if (cmd === "bench") console.log(JSON.stringify(stats, null, 2)); else printSummary(stats);
    if (!a.stats) fs.rmSync(statsFile, { force: true });
  }
  process.exit(code < 0 ? 1 : code);
}

async function main() {
  // Preserve the single-session benchmark for all explicit options.
  if (cmd === "bench" && process.argv.length === 3) {
    const child = Bun.spawn([process.execPath, path.join(ROOT, "tools/compare-chromium.ts")],
      { stdio: ["ignore", "inherit", "inherit"] });
    process.exit(await child.exited);
  }
  const scene = a.scene ?? (a.html !== undefined ? "river" : "world");
  if (a.html !== undefined && scene !== "river") throw new Error("--html is for the 3d-scene river adapter");
  if (scene === "river" && !["demo", "bench", "capture"].includes(cmd))
    throw new Error("The river adapter runs with demo, bench or capture");
  const htmlFile = scene === "river" ? riverPath(a.html) : undefined;
  if (a.frames !== undefined && (!Number.isSafeInteger(+a.frames) || +a.frames < 1))
    throw new Error("--frames must be a positive integer");
  if (cmd === "bench" && a.frames && a.seconds !== undefined) throw new Error("choose either --frames or --seconds");
  if (cmd === "bench" && a.seconds !== undefined && (!Number.isFinite(+a.seconds) || +a.seconds <= 0))
    throw new Error("--seconds must be positive");
  if (cmd === "bench" && (!Number.isFinite(+a.fps!) || +a.fps! <= 0)) throw new Error("--fps must be positive");
  const fast = a.term === "fast";
  if (fast && (cmd !== "bench" && cmd !== "demo" || a.sink)) throw new Error("--term fast is for demo or bench without --sink");
  if (!fast && (a["font-size"] || a.term) && !process.env.TT_IN_WINDOW && ["demo", "bench", "doctor"].includes(cmd)) return relaunchInWindow();
  if (cmd === "doctor") return doctor();
  if (cmd === "serve") {
    // Normal browser presentation of the same app (no token -> SDK stays inactive, DOM input is used).
    const { PageHost } = await import("./host");
    const host = new PageHost(`examples/${scene}/main.ts`, { onHello() {}, onFrame() {}, onClose() {}, onError() {} }, "/dev/null");
    await host.start();
    console.log(host.url.replace(/\?token=.*/, ""));
    return new Promise<void>(() => {});
  }
  let pageParams = Object.fromEntries((a.param ?? []).map((kv) => kv.split("=", 2) as [string, string]));
  if (htmlFile) {
    pageParams = riverParams(pageParams, a.html);
    if (pageParams.loop) throw new Error("The river adapter already schedules frames on credit. Omit --param loop.");
    if ("hour" in pageParams && (!pageParams.hour || !(+pageParams.hour >= 0 && +pageParams.hour < 24)))
      throw new Error("river hour must be in [0, 24)");
    if ("msaa" in pageParams && !["0", "4"].includes(pageParams.msaa)) throw new Error("river msaa must be 0 or 4");
  }
  if (cmd === "capture") {
    // Deterministic dataset capture: lockstep at 30 fps of scene time, autopilot camera, raw RGBA frames to --out.
    const raster = parseGrid(a.raster)!;
    if (!a.out) throw new Error("capture needs --out DIR");
    const session = new Session({
      backends: ["capture"], scene, htmlFile, fps: 1000, grid: parseGrid(a.grid) ?? { cols: 160, rows: 40 }, angle: a.angle!,
      glyphs: workerGlyphs(a.glyphs!), threads: 1, tolerance: 0, ss: 1, simplicity: 0, hysteresis: 0, samplePx: 1, sink: true,
      autopilot: true, fixedDt: 1 / 30, maxFrames: Number(a.frames ?? 24), pageParams, logDir: path.join(ROOT, ".logs"),
      capture: { outDir: a.out, raster: { w: raster.cols, h: raster.rows } },
    });
    const stats = await session.run() as { frames: unknown; errors: string[] };
    console.log(JSON.stringify({ out: a.out, frames: stats.frames, errors: stats.errors }));
    process.exit(stats.errors.length ? 1 : 0);
  }
  if (cmd !== "demo" && cmd !== "bench") { console.error(usage); process.exit(2); }
  if (!["auto", "fine", "dots"].includes(a.sampling!)) throw new Error("--sampling must be auto|fine|dots");
  if (!["off", "auto"].includes(a.pace!)) throw new Error("--pace must be off|auto");
  if (!Number.isInteger(+a.tolerance!) || +a.tolerance! < 0 || +a.tolerance! > 255) throw new Error("--tolerance must be an integer from 0 to 255");
  const { COLOR_TIERS, normalizeGlyphTier } = await import("./caps");
  if (a.colors !== "auto" && !COLOR_TIERS.includes(a.colors as never)) throw new Error(`--colors must be auto|${COLOR_TIERS.join("|")}`);
  if (a.glyphs !== "auto" && !WORKER_TIERS.includes(a.glyphs!)) normalizeGlyphTier(a.glyphs!);
  const backends = a.backend!.split(",").map((s) => s.trim()) as BackendName[];
  for (const b of backends) if (!BACKENDS.includes(b)) throw new Error(`unknown backend ${b}`);
  const blocks = backends.includes("rasterminal");
  if (blocks && (a.pace !== "off" || +a.tolerance! !== 0 || (a.ss !== undefined && +a.ss !== 1)))
    throw new Error("Rasterminal comparisons use --pace off --tolerance 0 --ss 1");
  const bench = cmd === "bench";
  const frameCount = bench && a.frames !== undefined ? Number(a.frames) : undefined;
  const sink = a.sink || (bench && !fast && !process.stdout.isTTY);
  if (fast && a.glyphs === "full" && backends.some((b) => b === "aniterm" || b === "glyph-fit"))
    throw new Error("--term fast supports worker glyphs up to --glyphs octants");
  const logDir = path.join(ROOT, ".logs");
  const session = new Session({
    fastWindow: fast ? { fontSize: Number(a["font-size"] ?? 1), windowed: a.windowed } : undefined,
    backends, scene, htmlFile, fps: +a.fps!, grid: parseGrid(a.grid) ?? (sink ? { cols: 160, rows: 45 } : undefined),
    maxCols: a["max-cols"] ? +a["max-cols"] : undefined, angle: a.angle!, glyphs: workerGlyphs(a.glyphs!), threads: +a.threads!,
    colors: a.colors, displayGlyphs: blocks && a.glyphs === "auto" && backends.every(b => b === "rasterminal" || b === "half-block")
      ? "halfblock" : WORKER_TIERS.includes(a.glyphs!) ? "auto" : a.glyphs, pace: a.pace !== "off",
    dither: a.dither === "on" ? true : a.dither === "off" ? false : undefined,
    tolerance: +a.tolerance!, ss: Number(a.ss ?? (blocks ? 1 : 2)), simplicity: +a.simplicity!, samplePx: a["sample-px"] === "auto" ? 0 : +a["sample-px"]!, sampling: a.sampling as Sampling, hysteresis: +a.hysteresis!, sink,
    seconds: bench && !frameCount ? Number(a.seconds ?? 10) : undefined, maxFrames: frameCount, fixedDt: frameCount ? 1 / 60 : undefined,
    autopilot: bench || a.autopilot!, logDir, statsFile: a.stats, pageParams,
  });
  const stats = await session.run() as DemoStats;
  if (bench) console.log(JSON.stringify(stats, null, 2));
  else printSummary(stats as DemoStats);
  process.exit((bench || htmlFile) && (stats.errors.length || (frameCount && stats.frames.emitted !== frameCount)) ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
