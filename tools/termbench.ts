#!/usr/bin/env bun
// What does a terminal pay for when it draws octant frames? Opens a fresh window at the given font size (your config is
// untouched, see src/termwin.ts), replays recorded courtyard frames encoded at several tolerances plus synthetic streams
// (one variable each: colour changes, cursor moves, glyph kind, colour uniqueness), and prints ms per frame here.
// Each frame uses ?2026 sync brackets. A DA1 reply (external) or glFinish (fast) drains the batch before timing ends.
//   bun tools/termbench.ts --term current --motion --grid 160x40 --repeat 5 [--glyphs halfblock]
//   bun tools/termbench.ts --motion --grid 160x40 --export DIR
//   bun tools/termbench.ts --blocks .eval/river-480x133 --term fast --font-size 2 --repeat 4
// --motion: replay the same lossless walking and turning streams, with a full warm-up paint.
// --strip: only the attribution test (the real tol-2 stream with colour escapes / cursor moves / glyphs removed).
// First run records 70 frames per camera into .eval/dumps (needs Chromium + GPU, about a minute).
// Findings so far (Ghostty 1.3.1, 2x4 px cells, 2026-12-11): ~0.5 us per colour change, ~0.03 us per glyph, the same in a
// visible and a hidden window; a moving tol-2 frame at 1219x315 costs ~24 ms.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { OctantBackend } from "../src/backends/octant";
import { GLYPH_TABLE } from "../src/backends/glyph-table";
import { headlessCaps, leaveRawMode, parseReplies, probeSequence, queryTerminal, resolveCaps } from "../src/caps";
import { Session } from "../src/session";
import type { FastTerminal } from "../src/fast/window";
import { runInWindow } from "../src/termwin";
import { median, streamDigest } from "./bench-util";
import { loadHalfFrames } from "./block-frames";

const ROOT = path.resolve(import.meta.dir, "..");
const DUMPS = path.join(ROOT, ".eval/dumps");
const REC = { cols: 1219, rows: 315, frames: 70 }; // the grid of a Ghostty window at --font-size 1 on a 2x display
const { values: a } = parseArgs({
  options: {
    term: { type: "string" }, "font-size": { type: "string", default: "1" }, windowed: { type: "boolean", default: false },
    label: { type: "string", default: "" }, out: { type: "string" }, strip: { type: "boolean", default: false },
    motion: { type: "boolean" }, grid: { type: "string" }, blocks: { type: "string" },
    repeat: { type: "string", default: "1" }, glyphs: { type: "string", default: "octant" },
    export: { type: "string" }, "check-glyphs": { type: "boolean" },
    inner: { type: "string" }, // internal: run the benchmark in this terminal, write results to this file
  },
});

const repeats = Number(a.repeat);
if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 100) throw new Error("expected --repeat 1..100");
if (!["octant", "halfblock"].includes(a.glyphs!)) throw new Error("expected --glyphs octant|halfblock");
if (a.blocks && (a.motion || a.strip || a.export || a.grid || a["check-glyphs"]))
  throw new Error("--blocks DIR replays the original capture grid and cannot be combined with other replay modes");
if (!a.motion && !a.blocks && (a.export || a.glyphs !== "octant" || repeats > 1)) throw new Error("use --motion with --export, --glyphs or --repeat");
if (a.export && !a.grid) throw new Error("--export requires an explicit --grid");
if (a.export && a["check-glyphs"]) throw new Error("run a display check separately from --export");
if (a.motion && a.strip) throw new Error("choose --motion or --strip");
if (a["check-glyphs"] && (process.env.TT_BENCH_CHECK_GLYPHS !== "1" || process.env.WAYLAND_DISPLAY !== "tt-bench"))
  throw new Error("--check-glyphs runs only inside scripts/bench-headless.sh");
if (!a.inner) await outer(); else await inner(a.inner);

// ------------------------------------------------------------------------------------------------- outer
async function outer() {
  if (!a.blocks) for (const cam of ["auto", "yaw"]) await ensureDump(cam);
  const term = a.term ?? "ghostty";
  const out = path.resolve(a.out ?? path.join(ROOT, ".logs", `termbench-${term}-fs${a["font-size"]}${a.label ? "-" + a.label : ""}.json`));
  if (a.export) {
    fs.mkdirSync(a.export, { recursive: true });
    await benchmark(path.join(a.export, "manifest.json"));
    console.log("Text replay written to", a.export);
    return;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + `.${process.pid}.tmp`;
  const args = [process.execPath, import.meta.path, "--term", term, "--inner", tmp, ...(a.strip ? ["--strip"] : [])];
  if (a.motion) args.push("--motion", "--repeat", String(repeats), "--glyphs", a.glyphs!);
  if (a.blocks) args.push("--blocks", path.resolve(a.blocks), "--repeat", String(repeats));
  if (a.grid) args.push("--grid", a.grid);
  if (a["check-glyphs"]) args.push("--check-glyphs");
  const opts = { term, fontSize: +a["font-size"]!, windowed: a.windowed,
    timeoutMs: 90_000 + 30_000 * repeats, stderrFile: out + ".log" };
  let code = 0;
  if (term === "fast") {
    const { FastTerminal } = await import("../src/fast/window");
    const window = new FastTerminal({ onInput() {}, onResize() {}, onHostKey(k) {
      if (k === "quit") { window.restore(); process.exit(1); }
    } }, opts);
    await window.start();
    try {
      await Bun.sleep(300); // wait for the window manager's initial size
      await benchmark(tmp, window);
    } finally { window.restore(); }
  } else if (term === "current") await inner(tmp);
  else code = await runInWindow(args, opts);
  if (code !== 0 || !fs.existsSync(tmp)) {
    const detail = fs.existsSync(tmp + ".error") ? fs.readFileSync(tmp + ".error", "utf8") : `see ${opts.stderrFile}`;
    throw new Error(`${term}: no results (exit ${code}): ${detail}`);
  }
  fs.renameSync(tmp, out);
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  console.log(`${d.term} ${d.grid} cells of ${d.cellPx} px${d.note ? ` (${d.note})` : ""}`);
  console.log("ms/frame  MB/s   KB/frame  cells   colour changes  moves   stream");
  for (const r of d.results) {
    console.log(`${r.msPerFrame.toFixed(2).padStart(8)}  ${r.MBps.toFixed(0).padStart(4)}  ${String(r.kbPerFrame).padStart(8)}  ${String(r.cellsPerFrame).padStart(6)}  ` +
      `${String(r.sgrPerFrame).padStart(14)}  ${String(r.movesPerFrame).padStart(6)}   ${r.name}`);
  }
  console.log(`results: ${path.relative(process.cwd(), out)}`);
  process.exit(0);
}

/** Records the octant fitter's output for one autopilot camera (lockstep, 60 fps of scene time) if it is missing. */
async function ensureDump(cam: string) {
  const dir = path.join(DUMPS, `${cam}-${REC.cols}x${REC.rows}`);
  if (fs.existsSync(path.join(dir, `frame_${String(REC.frames - 1).padStart(4, "0")}.bin`))) return;
  console.log(`termbench: recording ${REC.frames} ${cam} frames into ${path.relative(process.cwd(), dir)} (once)`);
  fs.rmSync(dir, { recursive: true, force: true });
  process.env.TT_DUMP = dir;
  const s = new Session({
    backends: ["octant"], scene: "world", fps: 1000, grid: { cols: REC.cols, rows: REC.rows }, angle: "vulkan", glyphs: "octants",
    threads: 1, tolerance: 2, ss: 1, simplicity: 0.0004, hysteresis: 0.0008, samplePx: 1, sampling: "dots", sink: true,
    autopilot: true, fixedDt: 1 / 60, maxFrames: REC.frames, logDir: path.join(ROOT, ".logs"), pageParams: cam === "auto" ? {} : { cam },
  });
  const st = await s.run() as { errors: string[] };
  delete process.env.TT_DUMP;
  if (st.errors.length) throw new Error(`recording failed: ${st.errors.join("; ")}`);
}

// ------------------------------------------------------------------------------------------------- inner
async function inner(outFile: string) {
  if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error("terminal replay needs a real TTY on stdin and stdout");
  if (a.inner) await Bun.sleep(350); // let the compositor apply the initial fullscreen size
  const restore = () => {
    process.stdin.pause();
    leaveRawMode();
    fs.writeSync(1, "\x1b[0m\x1b[?2026l\x1b[?7h\x1b[?25h\x1b[?1049l");
  };
  process.once("exit", restore);
  try { await benchmark(outFile); }
  catch (e) {
    if (a.inner) fs.writeFileSync(outFile + ".error", String((e as Error).stack ?? e));
    throw e;
  } finally { process.off("exit", restore); restore(); }
  if (a.inner) process.exit(0);
}

async function benchmark(outFile: string, fast?: FastTerminal) {
  const enc = new TextEncoder();
  const available = () => a.export ? [REC.cols, REC.rows] : fast ? [fast.cols, fast.rows - 1] : [process.stdout.columns, process.stdout.rows];
  let [cols, rows] = available();
  const screenSize = `${cols}x${rows}`;
  // Keep both streams in memory so trials can alternate without re-encoding.
  const blocks = a.blocks ? loadHalfFrames(a.blocks, 31) : undefined;
  if (blocks) {
    if (blocks.grid.cols > cols || blocks.grid.rows > rows)
      throw new Error(`capture ${blocks.grid.cols}x${blocks.grid.rows} does not fit ${screenSize}`);
    ({ cols, rows } = blocks.grid);
  }
  if (a.grid) {
    const m = /^(\d+)x(\d+)$/.exec(a.grid);
    if (!m || +m[1] < 1 || +m[2] < 1 || +m[1] > cols || +m[2] > rows)
      throw new Error(`grid ${a.grid} does not fit ${cols}x${rows}`);
    cols = +m[1]; rows = +m[2];
  }
  if (a.motion && (cols > REC.cols || rows > REC.rows)) {
    if (a.grid) throw new Error(`motion recording is only ${REC.cols}x${REC.rows}`);
    cols = Math.min(cols, REC.cols); rows = Math.min(rows, REC.rows);
  }
  const grid = `${cols}x${rows}`;
  const external = !fast && !a.export;
  const writeAll = (b: Uint8Array) => {
    let off = 0;
    while (off < b.length) {
      try { off += fs.writeSync(1, b, off, b.length - off); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0.2); }
    }
  };
  const w = (s: string | Uint8Array) => writeAll(typeof s === "string" ? enc.encode(s) : s);
  let inbuf = "";
  const until = async (re: RegExp, ms: number) => {
    const t0 = performance.now();
    while (!re.test(inbuf)) { if (performance.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 0)); }
    return true;
  };
  const da1 = async () => { inbuf = ""; const t0 = performance.now(); w("\x1b[c"); if (!(await until(/\x1b\[\?[\d;]*c/, 20000))) throw new Error("no DA1 reply"); return performance.now() - t0; };

  let cellPx = fast ? `${fast.caps.cellPx.w}x${fast.caps.cellPx.h}` : "?";
  let probe;
  if (external) {
    w("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J");
    const replies = parseReplies(await queryTerminal(probeSequence(false, process.env.TMUX ? "tmux" : ""), 1500));
    if (!replies.answered) throw new Error("cannot time this terminal without a DA1 reply");
    const caps = resolveCaps({ ...process.env, NO_COLOR: undefined }, replies);
    if (replies.cellPx) cellPx = `${replies.cellPx.w}x${replies.cellPx.h}`;
    probe = { terminal: caps.terminal, xtversion: replies.xtversion, sync: caps.sync, glyphs: caps.glyphs,
      color: caps.color, sgrRoundTrip: replies.sgrRoundTrip, multiplexer: caps.multiplexer };
    process.stdin.on("data", (d: Buffer) => {
      if (d.includes(3)) process.exit(130);
      inbuf += d.toString("latin1");
    });
    process.stdin.resume();
  }
  const note = blocks ? "same captured RGBA frames, alternating encoder order, initial full paint excluded"
    : cols < REC.cols || rows < REC.rows ? `smaller than the recorded ${REC.cols}x${REC.rows}: recorded streams are centre crops` : "";

  // recorded streams: the real encoder at several tolerances, cropped to the window
  const crop = (px: Uint8Array, c: number, r: number) => {
    const C = REC.cols, R = REC.rows, o = new Uint8Array(c * 2 * r * 4), y0 = (R - r) >> 1, x0 = (C - c) >> 1;
    for (let y = 0; y < r; y++) o.set(px.subarray(((y0 + y) * C * 2 + x0 * 2) * 4, ((y0 + y) * C * 2 + (x0 + c) * 2) * 4), y * c * 2 * 4);
    return o;
  };
  const N = 60;
  const recorded = async (cam: string, tol: number) => {
    const dir = path.join(DUMPS, `${cam}-${REC.cols}x${REC.rows}`);
    const c = Math.min(cols, REC.cols), r = Math.min(rows, REC.rows);
    const b = new OctantBackend(1, tol, 0.0004, 0.0008, "dots");
    b.setDisplay(headlessCaps({ colors: "truecolor", glyphs: a.glyphs }));
    await b.reset({ cols: c, rows: r, top: 0, left: 0 });
    const out: Uint8Array[] = [];
    for (let i = 0; i <= N; i++) {
      const f = path.join(dir, `frame_${String(i).padStart(4, "0")}.bin`);
      const data = fs.readFileSync(f);
      if (data.length !== REC.cols * REC.rows * 8) throw new Error(`Wrong frame length for ${f}`);
      out.push((await b.render(crop(data, c, r), c * 2, r)).ansi.slice());
    }
    return a.motion ? out : out.slice(1); // motion tests use the initial full paint for warm-up
  };
  // synthetic streams: `cells` octant (or ASCII) cells from the top; a fg+bg colour change every `sgrEvery` cells
  // (0: once per row); colours cycling, unique or from 16 pairs; a 1-cell cursor move every `gap` cells
  let seed = 99;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) & 255;
  const synthetic = (kind: "oct" | "ascii", cells: number, sgrEvery: number, colours: "cycle" | "unique" | "pal16" = "cycle", gap = 0) => {
    const out: Uint8Array[] = [];
    for (let f = 0; f < N; f++) {
      const parts: string[] = [];
      let left = cells;
      for (let r = 0; r < rows - 1 && left > 0; r++) {
        parts.push(`\x1b[${r + 1};1H`);
        for (let c = 0; c < cols && left > 0; c++, left--) {
          if (gap && c % gap === 0 && c) { parts.push("\x1b[C"); c++; }
          if (sgrEvery ? c % sgrEvery === 0 : c === 0) {
            if (colours === "unique") parts.push(`\x1b[38;2;${rnd()};${rnd()};${rnd()};48;2;${rnd()};${rnd()};${rnd()}m`);
            else if (colours === "pal16") { const k = rnd() & 15; parts.push(`\x1b[38;2;${k * 16};${200 - k * 8};${k * 9};48;2;${(k * 37) & 255};${k * 3};${100 + k}m`); }
            else { const v = (f * 7 + r * 3 + c) % 200; parts.push(`\x1b[38;2;${v};${255 - v};${(v * 3) % 256};48;2;${(v * 5) % 256};${v};${100 + (v % 100)}m`); }
          }
          parts.push(kind === "oct" ? String.fromCodePoint(0x1cd00 + ((f + r + c) % 200)) : String.fromCharCode(65 + ((f + r + c) % 26)));
        }
      }
      out.push(enc.encode(parts.join("")));
    }
    return out;
  };
  /** the stream with one element removed: "sgr" (colour escapes) | "moves" (CUF) | "glyphs" */
  const strip = (frames: Uint8Array[], what: string) => frames.map((f) => {
    const o = new Uint8Array(f.length); let n = 0;
    for (let i = 0; i < f.length;) {
      if (f[i] === 0x1b) {
        let j = i + 2; while (j < f.length && !(f[j] >= 0x40 && f[j] <= 0x7e)) j++;
        if (!((what === "sgr" && f[j] === 0x6d) || (what === "moves" && f[j] === 0x43))) { o.set(f.subarray(i, j + 1), n); n += j + 1 - i; }
        i = j + 1;
      } else { const len = f[i] < 0x80 ? 1 : f[i] < 0xe0 ? 2 : f[i] < 0xf0 ? 3 : 4; if (what !== "glyphs") { o.set(f.subarray(i, i + len), n); n += len; } i += len; }
    }
    return o.slice(0, n);
  });
  const count = (frames: Uint8Array[]) => {
    let sgr = 0, glyphs = 0, moves = 0, bytes = 0;
    for (const f of frames) {
      bytes += f.length;
      for (let i = 0; i < f.length;) {
        if (f[i] === 0x1b) { let j = i + 2; while (j < f.length && !(f[j] >= 0x40 && f[j] <= 0x7e)) j++; if (f[j] === 0x6d) sgr++; else if (f[j] === 0x48 || f[j] === 0x43) moves++; i = j + 1; }
        else { glyphs++; i += f[i] < 0x80 ? 1 : f[i] < 0xe0 ? 2 : f[i] < 0xf0 ? 3 : 4; }
      }
    }
    return { bytes, sgr, glyphs, moves };
  };

  const part = Math.floor(cols * (rows - 1) / 5);
  const auto2 = a.motion || blocks ? [] : await recorded("auto", 2);
  const tests: [string, () => Promise<Uint8Array[]> | Uint8Array[]][] = blocks ? [] : a.motion ? [
    [`autopilot, ${a.glyphs} tol0`, () => recorded("auto", 0)],
    [`turning, ${a.glyphs} tol0`, () => recorded("yaw", 0)],
  ] : a.strip ? [
    ["auto tol2", () => auto2],
    ["auto tol2, colour escapes removed", () => strip(auto2, "sgr")],
    ["auto tol2, cursor moves removed", () => strip(auto2, "moves")],
    ["auto tol2, glyphs removed", () => strip(auto2, "glyphs")],
  ] : [
    ["recorded autopilot, tol 2", () => auto2],
    ["recorded autopilot, tol 8", () => recorded("auto", 8)],
    ["recorded autopilot, tol 24", () => recorded("auto", 24)],
    ["recorded turning, tol 2", () => recorded("yaw", 2)],
    ["recorded turning, tol 24", () => recorded("yaw", 24)],
    ["20% cells, 1 colour change per row", () => synthetic("oct", part, 0)],
    ["20% cells, colour change every 2 cells", () => synthetic("oct", part, 2)],
    ["20% cells, colour change every cell", () => synthetic("oct", part, 1)],
    ["20% cells, every cell, unique colours", () => synthetic("oct", part, 1, "unique")],
    ["20% cells, every cell, 16 colour pairs", () => synthetic("oct", part, 1, "pal16")],
    ["20% cells ASCII, 1 colour change per row", () => synthetic("ascii", part, 0)],
    ["20% cells, cursor move every 2 cells", () => synthetic("oct", part, 0, "cycle", 2)],
    ["100% cells, 1 colour change per row", () => synthetic("oct", cols * (rows - 1), 0)],
  ];
  const results: Record<string, unknown>[] = [];
  const begin = enc.encode("\x1b[?2026h"), end = enc.encode("\x1b[0m\x1b[?2026l");
  if (blocks) {
    const { HalfBlockBackend } = await import("../src/backends/halfblock");
    const { RasterminalBackend } = await import("../src/backends/rasterminal");
    const { AnsiScreen } = await import("../src/fast/screen");
    const { verifyHalves } = await import("./verify_cells");
    for (const engine of [new HalfBlockBackend(1), new RasterminalBackend()]) {
      const bytes: Uint8Array[] = [];
      const screen = new AnsiScreen(cols, rows);
      try {
        await engine.reset(blocks.grid);
        for (const px of blocks.data) {
          const { ansi } = await engine.render(px, cols, rows * 2);
          // Both native backends reuse the output buffer on their next render.
          bytes.push(Uint8Array.from(ansi));
          screen.write(begin); screen.write(ansi); screen.write(end);
          verifyHalves(px, screen, blocks.grid, 1);
        }
      } finally { await engine.dispose(); }
      tests.push([engine.name, () => bytes]);
    }
  }
  const send = async (f: Uint8Array) => {
    if (fast) await fast.write([begin, f, end]);
    else { w(begin); w(f); w(end); }
  };
  const flush = () => fast ? fast.drain() : da1();
  let swatch;
  if (a["check-glyphs"]) {
    // A solid border provides cell dimensions and origin, even when the terminal ignores CSI 16 t.
    const green = "\x1b[48;2;7;249;73m", white = "\x1b[38;2;255;255;255;48;2;0;0;0m";
    const [screenCols, screenRows] = available();
    if (screenCols < 20 || screenRows < 20) throw new Error("glyph check requires 20x20 cells");
    // Stay away from Weston's virtual pointer near 100,100.
    const x = Math.floor((screenCols - 18) / 2) + 1, y = Math.floor((screenRows - 18) / 2) + 1;
    let chart = "";
    for (let row = 0; row < 18; row++) {
      chart += `\x1b[${row + y};${x}H` + green;
      chart += row === 0 || row === 17 ? " ".repeat(18)
        : " " + white + GLYPH_TABLE.slice((row - 1) * 16, row * 16).join("") + green + " ";
    }
    await send(enc.encode(chart));
    await flush();
    await Bun.sleep(250); // allow a compositor repaint, outside all timed sections
    const check = Bun.spawnSync([path.join(ROOT, ".venv/bin/python"), "-I", path.join(ROOT, "tools/check-glyphs.py")],
      { timeout: 10000, stdout: "pipe", stderr: "pipe" });
    if (check.exitCode !== 0) throw new Error("glyph check failed: " + check.stderr.toString());
    swatch = JSON.parse(check.stdout.toString());
    await send(enc.encode("\x1b[0m\x1b[2J"));
  }
  const timedBatch = async (frames: Uint8Array[], paint?: Uint8Array) => {
    if (paint) await send(paint);
    await flush();
    const t0 = performance.now();
    for (const f of frames) await send(f);
    await flush();
    const ms = (performance.now() - t0) / frames.length;
    if (available().join("x") !== screenSize) throw new Error("window size changed during the benchmark");
    return ms;
  };
  const paired = new Map<string, number[]>();
  if (blocks) {
    for (let trial = 0; trial < repeats; trial++) {
      for (const [name, make] of trial % 2 ? [...tests].reverse() : tests) {
        const [paint, ...frames] = await make();
        const samples = paired.get(name) ?? [];
        samples.push(await timedBatch(frames, paint));
        paired.set(name, samples);
      }
    }
  }
  for (const [name, make] of tests) {
    const frames = await make();
    // Hash the actual framed stream including the untimed initial paint. DA1 is a separate timing fence.
    const stream = frames.flatMap(f => [begin, f, end]);
    const streamSha256 = streamDigest(stream);
    if (a.export) {
      const file = results.length ? "turn.ansi" : "walk.ansi";
      const fd = fs.openSync(path.join(a.export, file), "w");
      try { for (const bytes of stream) fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
      results.push({ name, file, streamSha256, frames: frames.length - 1 });
      continue;
    }
    const paint = a.motion || blocks ? frames.shift() : undefined;
    const st = count(frames);
    const samplesMs = paired.get(name) ?? [];
    if (!blocks) for (let trial = 0; trial < repeats; trial++) samplesMs.push(await timedBatch(frames, paint));
    const ms = median(samplesMs);
    const wireBytes = st.bytes + frames.length * (begin.length + end.length);
    results.push({ name, sha256: streamDigest(frames), streamSha256, frames: frames.length, samplesMs,
      msPerFrame: +ms.toFixed(4), MBps: +(wireBytes / frames.length / ms / 1000).toFixed(1),
      kbPerFrame: Math.round(st.bytes / frames.length / 1024), cellsPerFrame: Math.round(st.glyphs / frames.length),
      sgrPerFrame: Math.round(st.sgr / frames.length), movesPerFrame: Math.round(st.moves / frames.length) });
    if (fast) {
      await fast.write(enc.encode("\x1b[0m\x1b[2J"));
      await Bun.sleep(0);
    } else w("\x1b[0m\x1b[2J");
  }
  const common = { grid, glyphs: blocks ? "halfblock" : a.glyphs, colors: "truecolor", note, results,
    sourceSha256: blocks && streamDigest(blocks.data) };
  fs.writeFileSync(outFile, JSON.stringify(a.export ? common : { ...common,
    term: a.term ?? "ghostty", screenSize, cellPx, probe, swatch, fence: fast ? "glFinish" : "DA1" }, null, 1));
}
