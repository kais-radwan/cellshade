// Session coordinator: grid/generation management, newest-frame scheduling with credits, backend dispatch,
// ordered output, HUD, input forwarding and measurement.
import fs from "node:fs";
import { glyphMask, uiColor } from "./backends/cells";
import { HalfBlockBackend } from "./backends/halfblock";
import { nativeStatus } from "./backends/native";
import { CaptureBackend } from "./backends/capture";
import { OctantBackend, type Sampling } from "./backends/octant";
import type { Backend, GridSpec } from "./backends/types";
import { WorkerBackend } from "./backends/worker";
import { PageHost } from "./host";
import { FrameDecoder } from "./frameDecoder";
import { FORMAT_OCTANT_CELLS, FORMAT_RGBA8_BOTTOM_UP, FRAME_HEADER_BYTES, readFrameHeader, type FrameHeader, type TerminalInputEvent } from "./protocol";
import { describeCaps, headlessCaps, type DisplayCaps } from "./caps";
import { Pacer } from "./pacing";
import type { FastTerminal, FastWindowOptions } from "./fast/window";
import { sanitize, TerminalSession, type HostKey, type TerminalHandlers } from "./terminal";

export type BackendName = "octant" | "half-block" | "glyph-fit" | "aniterm" | "capture" | "rasterminal";

export interface SessionOptions {
  backends: BackendName[]; // first is active; `b` cycles
  scene: string;
  htmlFile?: string; // single-file 3d-scene build, used only by the river adapter
  fps: number;
  grid?: { cols: number; rows: number };
  maxCols?: number;
  angle: string;
  glyphs: string;
  threads: number;
  tolerance: number;
  ss: number;
  simplicity: number;
  samplePx: number;
  /** Octant fitter sample grid: auto (by terminal cell size) | fine | dots. */
  sampling?: Sampling;
  fixedDt?: number; // lockstep capture
  maxFrames?: number; // stop after this many emitted frames
  pageParams?: Record<string, string>; // appended to the page URL (scene parameters)
  capture?: { outDir: string; raster: { w: number; h: number } };
  hysteresis: number;
  fastWindow?: FastWindowOptions;
  sink: boolean; // bench mode: no terminal, output to /dev/null
  seconds?: number; // bench duration
  /** Matched live benchmark. Start both sides from their first ready frame,
   *  then measure a full time window after warm-up without lockstep credits. */
  compare?: { warmupMs: number; bundle?: string };
  autopilot: boolean;
  logDir: string;
  statsFile?: string;
  colors?: string; // auto | truecolor | 256 | 16 | 8 | mono
  displayGlyphs?: string; // auto | octant | legacy13 | quadrant | halfblock | ascii
  pace?: boolean; // opt in to trading picture quality for throughput
  dither?: boolean; // ordered dithering between palette colours (default: on for 16/8 colours)
}

interface Pending { buf: Uint8Array; h: FrameHeader; recvAt: number; decodedAt: number }
interface View {
  backend: string; grid: string; capture: string; frame: string;
  cellPx: { w: number; h: number } | null;
}

const enc = new TextEncoder();
const SYNC_BEGIN = enc.encode("\x1b[?2026h");
const SYNC_END = enc.encode("\x1b[0m\x1b[?2026l");
const RESET = enc.encode("\x1b[0m");
const EMPTY = new Uint8Array(0);
const now = () => performance.timeOrigin + performance.now();

// Two snapshots per benchmark. Linux PSI "some" counts microseconds in
// which at least one runnable task was waiting for CPU, system-wide.
function cpuPressure() {
  if (process.platform !== "linux") return;
  try {
    const m = /^some .*total=(\d+)/m.exec(fs.readFileSync("/proc/pressure/cpu", "utf8"));
    if (m) return { at: performance.now(), us: Number(m[1]) };
  } catch { /* the kernel or container may not expose PSI */ }
}

function pct(xs: number[], p: number) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}
const dist = (xs: number[]) => ({ p50: round(pct(xs, 50)), p95: round(pct(xs, 95)), p99: round(pct(xs, 99)) });

export class Session {
  private term: TerminalSession | FastTerminal | null = null;
  private host!: PageHost;
  private backends = new Map<BackendName, Backend>();
  private backendIdx = 0;
  private backend!: Backend;
  private grid!: GridSpec;
  private generation = 0;
  private capture = { w: 0, h: 0 }; // size the app renders at
  private frame = { w: 0, h: 0, format: FORMAT_RGBA8_BOTTOM_UP }; // what crosses the WebSocket
  private slot: Pending | null = null;
  private decoder = new FrameDecoder();
  private deltaFrames = 0;
  private residualFrames = 0;
  private wireBytes = 0;
  private fullBytes = 0;
  private gpuBytes = 0;
  private gpuDiffFrames = 0;
  private busy = false;
  private regridPending = false;
  private clearScreen = true;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeStartedAt = 0;
  private resizeTargetGen = 0;
  private lastCreditAt = 0;
  private creditTimer: ReturnType<typeof setTimeout> | null = null;
  private quitting = false;
  private done!: () => void;
  private finished = new Promise<void>((r) => (this.done = r));
  private gl = "";
  private hudOn = true;
  private hudText = "";
  private paused = false;
  private inputSeq = 0;
  private inputTimes = new Map<number, number>();
  private errors: string[] = [];
  private startedAt = 0;
  private measuredAt?: number;
  private userAgent?: string;
  private gameLoadMs?: number;
  private lastConvertMs = Infinity;
  private credits: number[] = []; // send times of outstanding credits, in delivery order
  private writeEma = 0;
  private creditLatencyMs = 0; // EMA: credit sent -> frame received (rAF wait + render + readback + transfer)
  private display: DisplayCaps;
  private pacer: Pacer;
  private paceScale = 1;
  private paceColor256 = false;
  private paceLog: { t: number; level: number; fps: number; tol: number; scale: number; duty: number; rate: number; why: string }[] = [];
  private syncBegin = SYNC_BEGIN;
  private syncEnd = SYNC_END;
  private hudSgr = "\x1b[38;2;200;200;205m\x1b[48;2;24;24;28m";

  // stats
  private view!: View;
  private emitTimes: number[] = [];
  private samples: { view: View; at: number; page: number; readback: number; transfer: number; unpack: number; queue: number; backend: number; ipc: number; write: number; total: number; bytes: number; tol: number }[] = [];
  private appliedTol = -1;
  private inputLatency: number[] = [];
  private received = 0;
  private frameWorker = false;
  private workerPack = false;
  private pressureStart?: ReturnType<typeof cpuPressure>;
  private cpuPressurePercent?: number | null;
  private dropped = 0;
  private stale = 0;
  private resizeRecoveries: number[] = [];

  constructor(private o: SessionOptions) {
    this.display = headlessCaps({ colors: o.colors, glyphs: o.displayGlyphs });
    this.pacer = new Pacer(o.fps, o.tolerance, false, true);
  }

  /** Terminal tiers are known (after probing, or from overrides when headless): configure everything that depends on them. */
  private applyDisplay(d: DisplayCaps) {
    if (this.o.dither !== undefined) d.dither = this.o.dither;
    this.display = d;
    this.paceColor256 = false;
    for (const b of this.backends.values()) b.setDisplay?.(d);
    // ?2026 brackets cost 16 bytes a frame; drop them where the terminal said no or is too old to know.
    const sync = !d.legacy && (d.sync !== false);
    this.syncBegin = sync ? SYNC_BEGIN : EMPTY;
    this.syncEnd = sync ? SYNC_END : RESET;
    const fg = uiColor(d, [200, 200, 205], true), bg = uiColor(d, [24, 24, 28], false);
    this.hudSgr = [fg, bg].filter(Boolean).map((p) => `\x1b[${p}m`).join("");
    this.pacer = new Pacer(this.o.fps, this.o.tolerance, !!this.term && !!this.o.pace, d.sync === true);
  }

  async run(): Promise<Record<string, unknown>> {
    fs.mkdirSync(this.o.logDir, { recursive: true });
    if (!this.o.sink) {
      const handlers: TerminalHandlers = {
        onInput: (e) => this.forwardInput(e),
        onHostKey: (k) => { void this.hostKey(k).catch(e => this.fatal(String(e))); },
        onResize: () => this.scheduleRegrid(),
        onCellSize: () => this.scheduleRegrid(),
      };
      const overrides = { colors: this.o.colors, glyphs: this.o.displayGlyphs };
      this.term = this.o.fastWindow
        ? new (await import("./fast/window")).FastTerminal(handlers, this.o.fastWindow, overrides)
        : new TerminalSession(handlers, overrides);
    }
    let hudTimer: ReturnType<typeof setInterval> | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
    const startTiming = () => {
      clearTimeout(timeout);
      this.startedAt = now();
      if (this.o.compare) timeout = setTimeout(() => this.fatal("Incomplete benchmark window"),
        this.o.seconds! * 1000 + this.o.compare.warmupMs + 15_000);
      else if (this.o.seconds) timeout = setTimeout(() => this.quit(), this.o.seconds * 1000 + 3000);
      else if (this.o.maxFrames) {
        // A missing asset or a dead browser must not silently stall a benchmark matrix.
        const check = () => {
          if (now() - (this.samples.at(-1)?.at ?? this.startedAt) > 60_000) this.fatal("no frame received for 60 seconds");
          else timeout = setTimeout(check, 5000);
        };
        timeout = setTimeout(check, 60_000);
      }
    };
    const launch = now();
    const waitForFrame = this.o.htmlFile || this.o.compare;
    const params = this.o.fastWindow && !this.o.fixedDt && !this.o.sink
      ? { frameWorker: "1", ...this.o.pageParams } : this.o.pageParams;
    this.host = new PageHost(`examples/${this.o.scene}/main.ts`, {
      onHello: (m) => {
        this.gl = sanitize(m.gl);
        this.userAgent = m.userAgent;
        this.frameWorker = !!m.frameWorker;
        this.workerPack = !!m.workerPack;
        this.applyConfig();
      },
      onFrame: (b) => {
        if (!this.received && (this.o.seconds || this.o.maxFrames)) this.pressureStart = cpuPressure();
        if (waitForFrame && !this.received && !this.quitting) {
          // Terrain generation and shader compilation can take longer than
          // the whole benchmark. Time a full run from the first game frame.
          this.gameLoadMs = now() - launch;
          startTiming();
        }
        this.onFrame(b);
      },
      onClose: () => { if (!this.quitting) this.fatal("page disconnected"); },
      onError: (m) => this.o.maxFrames || waitForFrame ? this.fatal(sanitize(m)) : this.errors.push(sanitize(m)),
    }, `${this.o.logDir}/chromium.log`, params, this.o.htmlFile);

    try {
      if (this.o.maxFrames || waitForFrame) {
        // A bundler stall occurs before the first-frame watchdog can start.
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("page bundle timed out after 60 seconds")), 60_000);
        });
        await Promise.race([this.host.start(this.o.compare ? this.o.compare.bundle : process.env.TT_BENCH_BUNDLE), deadline]);
        clearTimeout(timeout);
      } else await this.host.start();
      this.host.launchBrowser(this.o.angle, "chromium", !!this.o.compare);
      this.backend = await this.getBackend(this.o.backends[0]);
      if (this.term) {
        await this.term.start();
        this.applyDisplay(this.term.display);
      } else this.applyDisplay(this.display);
      await this.applyRegrid();
      if (!waitForFrame) startTiming();
      else if (!this.received) {
        timeout = setTimeout(() => this.fatal("No scene frame after 120 seconds. Check chromium.log and page.log."), 120_000);
        if (this.term && this.o.htmlFile) await this.term.write(enc.encode(`\x1b[2J\x1b[${this.term.rows};1HLoading river terrain and shaders...  q quit`));
      }
      hudTimer = setInterval(() => this.refreshHud(), 250);
      await this.finished;
      if (this.pressureStart) {
        const a = this.pressureStart, b = cpuPressure();
        if (b && b.at > a.at) this.cpuPressurePercent = round((b.us - a.us) / (10 * (b.at - a.at)));
      }
    } finally {
      this.quitting = true;
      clearInterval(hudTimer);
      clearTimeout(timeout);
      if (this.creditTimer) clearTimeout(this.creditTimer);
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      try { await this.term?.drain(); }
      finally {
        this.term?.restore();
        await this.host.stop();
        for (const b of this.backends.values()) await b.dispose();
      }
    }
    const stats = this.summary();
    if (this.o.statsFile) fs.writeFileSync(this.o.statsFile, JSON.stringify(stats, null, 2));
    return stats;
  }

  /** Physical picture aspect: real cell pixels when the terminal reports them, else the nominal 1:2 cell. */
  private displayAspect(): number {
    const px = this.term?.caps.cellPx;
    const cellAspect = px ? px.w / px.h : 0.5;
    return (this.grid.cols * cellAspect) / this.grid.rows;
  }

  private get pageMode(): "rgba" | "octant" {
    return this.backend instanceof OctantBackend ? "octant" : "rgba";
  }

  private async getBackend(name: BackendName): Promise<Backend> {
    let b = this.backends.get(name);
    if (b) return b;
    b = name === "capture" ? new CaptureBackend(this.o.capture!.outDir, this.o.capture!.raster, {
        scene: this.o.scene, params: this.o.pageParams ?? {}, fixedDt: this.o.fixedDt, htmlSha256: this.host.htmlSha256,
      })
      : name === "octant" ? new OctantBackend(this.o.samplePx, this.o.tolerance, this.o.simplicity, this.o.hysteresis, this.o.sampling)
      : name === "half-block" ? new HalfBlockBackend(this.o.ss, this.o.tolerance)
      : name === "rasterminal" ? new (await import("./backends/rasterminal")).RasterminalBackend()
      : new WorkerBackend({ backend: name, glyphs: this.o.glyphs, tolerance: this.o.tolerance, threads: this.o.threads, logFile: `${this.o.logDir}/worker-${name}.log` });
    await b.init();
    b.setDisplay?.(this.effectiveDisplay());
    b.setTolerance?.(this.pacer.tolerance);
    this.backends.set(name, b);
    return b;
  }

  // ------------------------------------------------------------------------------------------ geometry
  private computeGrid() {
    this.backend.setCellPx?.(this.term?.caps.cellPx ?? null);
    const termCols = this.term?.cols ?? this.o.grid?.cols ?? 160;
    const termRows = this.term?.rows ?? (this.o.grid ? this.o.grid.rows + 1 : 46);
    const availRows = Math.max(1, termRows - (this.term ? 1 : 0)), availCols = termCols;
    let cols = Math.min(availCols, this.o.grid?.cols ?? availCols);
    let rows = Math.min(availRows, this.o.grid?.rows ?? availRows);
    // CPU neural/fit backends cannot keep up with a full-size grid: shrink, keeping the screen's aspect.
    const cpuWorker = this.backend instanceof WorkerBackend && (this.backend.info as { device?: string }).device === "cpu";
    const maxCols = this.o.maxCols ?? (cpuWorker && !this.o.grid ? 80 : 0);
    if (maxCols && cols > maxCols) { rows = Math.min(rows, Math.max(4, Math.round(rows * (maxCols / cols)))); cols = maxCols; }
    // Adaptive pacing on a terminal that cannot keep up: a smaller, centred picture.
    this.paceScale = this.pacer.scale;
    if (this.paceScale < 1) {
      cols = Math.min(cols, Math.max(16, Math.round(cols * this.paceScale)));
      rows = Math.min(rows, Math.max(6, Math.round(rows * this.paceScale)));
    }
    // Rasterminal addresses from (1,1). Keep both sides of a live A/B in place.
    this.grid = this.o.backends.includes("rasterminal") ? { cols, rows, top: 0, left: 0 }
      : { cols, rows, top: Math.floor((availRows - rows) / 2), left: Math.floor((availCols - cols) / 2) };
    const r = this.backend.cellRaster({ cols, rows });
    this.capture = { w: cols * r.w, h: rows * r.h };
    this.frame = this.pageMode === "octant"
      ? { w: cols * 2, h: rows, format: FORMAT_OCTANT_CELLS }
      : { w: this.capture.w, h: this.capture.h, format: FORMAT_RGBA8_BOTTOM_UP };
  }

  private scheduleRegrid() {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeStartedAt ||= now();
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      this.regridPending = true;
      this.kick();
    }, this.o.fastWindow ? 16 : 80);
  }

  /** Runs between frames only, so no frame of the old geometry can be written after the screen is cleared. */
  private async applyRegrid() {
    this.regridPending = false;
    this.computeGrid();
    this.generation++;
    if (this.resizeStartedAt) this.resizeTargetGen = this.generation;
    this.slot = null;
    this.decoder.reset();
    this.lastConvertMs = Infinity;
    if (this.creditTimer) { clearTimeout(this.creditTimer); this.creditTimer = null; }
    this.credits.length = 0; // the page drops its credits on the new config
    this.writeEma = this.creditLatencyMs = 0;
    await this.backend.reset(this.grid);
    // Keep each continuous run separate. The last backend name must never
    // end up attached to FPS samples collected in a different mode.
    this.view = {
      backend: this.backend.description, grid: `${this.grid.cols}x${this.grid.rows}`,
      capture: `${this.capture.w}x${this.capture.h}`, frame: `${this.frame.w}x${this.frame.h}`,
      cellPx: this.term?.caps.cellPx ?? null,
    };
    this.emitTimes.length = 0;
    this.clearScreen = true;
    this.applyConfig();
  }

  private applyConfig() {
    if (!this.host.connected || !this.grid) return;
    const r = this.backend.cellRaster(this.grid);
    const oc = this.backend instanceof OctantBackend ? this.backend : null;
    const cellDeltas = !!oc && process.env.TT_DELTA !== "0";
    this.host.send({
      t: "config", generation: this.generation, width: this.capture.w, height: this.capture.h, autopilot: this.o.autopilot,
      scene: this.o.scene, mode: this.pageMode, cols: this.grid.cols, rows: this.grid.rows, cellW: r.w, cellH: r.h,
      simplicity: oc?.simplicity ?? 0, hysteresis: oc?.hysteresis ?? 0, fixedDt: this.o.fixedDt ?? 0,
      displayAspect: this.displayAspect(),
      // Monochrome re-dithers the sub-cells on the host, so it wants the most faithful 2-colour fit.
      glyphMask: glyphMask(this.display.color === "mono" ? "octant" : this.display.glyphs),
      sampleGrid: oc?.sampleGrid,
      cellDeltas, adaptiveCredits: this.adaptiveCredits,
      cellResiduals: cellDeltas && process.env.TT_DELTA !== "pairs" && this.decoder.prepareResiduals(this.frame.w * this.frame.h * 4),
    });
    this.grantCredit();
  }

  // ------------------------------------------------------------------------------------------ frames
  private get adaptiveCredits() {
    return this.o.pageParams?.adaptiveCredits === "1" && !process.env.TT_DEPTH && this.pipelineDepth === 3;
  }

  /** Up to two GPU readbacks plus one worker send. Slow backends and lockstep capture use one credit. */
  private get pipelineDepth() {
    if (this.o.fixedDt) return 1; // never overwrite a lockstep frame
    if (process.env.TT_DEPTH) return +process.env.TT_DEPTH; // A/B testing
    // The worker can send a completed frame while both GPU slots stay
    // occupied. Keep ordinary tty backpressure and lockstep capture unchanged.
    if (this.frameWorker && this.o.fastWindow && this.pageMode === "octant" && this.display.color === "truecolor") return 3;
    if (this.writeEma > 1000 / this.pacer.fps) return 1;
    if (this.pageMode === "octant" && this.display.color === "truecolor") return 2;
    return this.lastConvertMs < 0.5 * (1000 / this.pacer.fps) ? 2 : 1;
  }

  /** Grants the page one capture, no sooner than the fps cap allows and no sooner than `minDelay` ms; keeps topping up
   *  to the pipeline depth. */
  private grantCredit(minDelay = 0) {
    if (this.paused || this.quitting || this.slot || this.creditTimer || this.credits.length >= this.pipelineDepth) return;
    const wait = Math.max(minDelay, this.lastCreditAt + 1000 / this.pacer.fps - now());
    const send = () => {
      this.creditTimer = null;
      if (this.paused || this.quitting || this.slot || this.credits.length >= this.pipelineDepth) return;
      this.lastCreditAt = now();
      this.credits.push(this.lastCreditAt);
      this.host.send({ t: "credit" });
      this.grantCredit();
    };
    if (wait > 1) this.creditTimer = setTimeout(send, wait); else send();
  }

  private onFrame(buf: Uint8Array) {
    const recvAt = now();
    let h: FrameHeader;
    try { h = readFrameHeader(buf); } catch (e) { this.fatal(String(e)); return; }
    this.received++;
    this.wireBytes += buf.byteLength;
    this.fullBytes += FRAME_HEADER_BYTES + h.stride * h.height;
    this.gpuBytes += h.gpuBytes || h.stride * h.height;
    if (h.gpuBytes) this.gpuDiffFrames++;
    if (h.delta) this.deltaFrames++;
    if (h.residuals) this.residualFrames++;
    if (h.generation !== this.generation || h.format !== this.frame.format || h.width !== this.frame.w || h.height !== this.frame.h) {
      this.stale++; return;
    }
    try { buf = this.decoder.decode(buf, h); } catch (e) { this.fatal(String(e)); return; }
    const decodedAt = now();
    const sent = this.credits.shift();
    if (sent !== undefined) {
      const lat = recvAt - sent;
      this.creditLatencyMs = this.creditLatencyMs ? this.creditLatencyMs * 0.8 + lat * 0.2 : lat;
    }
    if (this.slot) this.dropped++; // newest frame wins; never queue more than one
    this.slot = { buf, h, recvAt, decodedAt };
    this.kick();
  }

  private kick() {
    if (!this.busy && !this.quitting) void this.processLoop();
  }

  private async processLoop() {
    this.busy = true;
    try {
      while (!this.quitting) {
        // A key can arrive while a slow tty is still consuming the previous
        // frame. Finish that write and its measurements before switching.
        const requested = this.o.backends[this.backendIdx];
        if (requested !== this.backend.name) {
          const next = await this.getBackend(requested);
          if (this.quitting || requested !== this.o.backends[this.backendIdx]) continue;
          this.backend = next;
          this.regridPending = true;
        }
        if (this.regridPending) { await this.applyRegrid(); continue; }
        const p = this.slot;
        if (!p) break;
        this.slot = null;
        // Let the page capture the next frame while this one converts, timed so it arrives about when the
        // conversion finishes: earlier only makes it wait in the slot (latency), later idles the backend.
        // Include terminal backpressure. Aim a little early to absorb jitter,
        // and never grant more captures while a frame is waiting for the writer.
        const lead = this.lastConvertMs + 0.8 * this.writeEma - this.creditLatencyMs;
        this.grantCredit(Number.isFinite(lead) ? Math.max(0, lead) : 0);
        await this.present(p);
      }
    } catch (e) {
      this.fatal(String((e as Error).stack ?? e));
    } finally {
      this.busy = false;
      if (this.quitting) this.done();
    }
  }

  private dumped = 0;
  private async present(p: Pending) {
    const t0 = now();
    const pixels = p.buf.subarray(FRAME_HEADER_BYTES);
    // Dev hook: TT_DUMP=DIR saves every presented frame (backend input) + the grid, for offline encoder studies.
    const dump = process.env.TT_DUMP;
    if (dump) {
      if (!this.dumped) fs.mkdirSync(dump, { recursive: true });
      fs.writeFileSync(`${dump}/grid.json`, JSON.stringify({ ...this.grid, width: p.h.width, height: p.h.height, format: p.h.format }));
      fs.writeFileSync(`${dump}/frame_${String(this.dumped++).padStart(4, "0")}.bin`, pixels);
    }
    const tol = this.pacer.tolerance;
    const out = await this.backend.render(pixels, p.h.width, p.h.height);
    if (this.o.fastWindow && (this.resizeTimer || this.regridPending)) return;
    const t1 = now();
    const parts: Uint8Array[] = [this.syncBegin];
    const full = this.clearScreen;
    if (full) { parts.push(enc.encode("\x1b[0m\x1b[2J")); this.clearScreen = false; this.hudText = ""; }
    parts.push(out.ansi, this.syncEnd);
    const hud = this.hudBytes();
    if (hud) parts.splice(parts.length - 1, 0, hud);
    const bytes = parts.reduce((n, p) => n + p.length, 0);
    if (this.term) await this.term.write(parts);
    else await nullWrite(parts);
    let t2 = now();
    if (this.o.compare && this.term) {
      // As in the direct browser run, drain at the two measurement boundaries
      // only. Include work still queued at the end of the timed window.
      const first = this.samples[0]?.at ?? t2;
      const boundary = this.measuredAt === undefined ? t2 - first >= this.o.compare.warmupMs
        : t2 - this.measuredAt >= this.o.seconds! * 1000;
      if (boundary) {
        await this.term.drain();
        t2 = now();
        this.measuredAt ??= t2;
      }
    }
    if (!full && this.term) this.writeEma = this.writeEma * 0.7 + (t2 - t1) * 0.3;
    if (this.pacer.onFrame(bytes, t2 - t1, t2)) this.applyPace(t2);
    const nextTol = this.pacer.tolerance;
    if (nextTol !== this.appliedTol) { this.appliedTol = nextTol; for (const b of this.backends.values()) b.setTolerance?.(nextTol); }

    this.emitTimes.push(t2);
    // Recovery = terminal resize event -> first frame of the new geometry fully written.
    if (this.resizeStartedAt && this.resizeTargetGen && p.h.generation >= this.resizeTargetGen) {
      this.resizeRecoveries.push(t2 - this.resizeStartedAt);
      this.resizeStartedAt = 0; this.resizeTargetGen = 0;
    }
    const backendMs = out.renderMs + out.encodeMs;
    this.lastConvertMs = t1 - t0;
    this.samples.push({
      view: this.view, at: t2, page: p.h.renderMs, readback: p.h.readbackMs,
      transfer: p.recvAt - (p.h.captureTime + p.h.readbackMs), unpack: p.decodedAt - p.recvAt, queue: t0 - p.decodedAt,
      backend: backendMs, ipc: t1 - t0 - backendMs, write: t2 - t1, total: t2 - p.h.captureTime, bytes, tol,
    });
    if (!this.o.maxFrames && !this.o.compare && this.samples.length > 20000) this.samples.splice(0, 10000);
    for (const [seq, t] of this.inputTimes) {
      if (seq <= p.h.inputSeq) { this.inputLatency.push(t2 - t); this.inputTimes.delete(seq); }
    }
    if (this.o.compare) {
      if (this.measuredAt && t2 - this.measuredAt >= this.o.seconds! * 1000) this.quit();
    } else if (this.o.seconds && t2 - this.startedAt > this.o.seconds * 1000) this.quit();
    if (this.o.maxFrames && this.samples.length >= this.o.maxFrames) this.quit();
  }

  private applyPace(t: number) {
    const p = this.pacer;
    this.paceLog.push({ t: round(t - this.startedAt)!, level: p.level, fps: p.fps, tol: p.tolerance, scale: p.scale, duty: round(p.duty)!, rate: Math.round(p.rate), why: p.note });
    for (const b of this.backends.values()) b.setTolerance?.(p.tolerance);
    if (p.color256 !== this.paceColor256) {
      this.paceColor256 = p.color256;
      const d = this.effectiveDisplay();
      for (const b of this.backends.values()) b.setDisplay?.(d); // full repaint at the new colour tier
    }
    if (p.scale !== this.paceScale) this.regridPending = true; // picked up by processLoop between frames
  }

  /** The detected display, with 24-bit colour downgraded to 256 while pacing needs the bytes. */
  private effectiveDisplay(): DisplayCaps {
    return this.paceColor256 && this.display.color === "truecolor" ? { ...this.display, color: "256" } : this.display;
  }

  // ------------------------------------------------------------------------------------------ HUD
  private rollingFps() {
    const t = now();
    while (this.emitTimes.length && this.emitTimes[0] < t - 1000) this.emitTimes.shift();
    return this.emitTimes.length;
  }

  private hudLine(): string {
    const s = this.samples.slice(-30).filter(x => x.view === this.view);
    const avg = (k: "backend" | "write" | "total" | "bytes") => s.length ? s.reduce((a, x) => a + x[k], 0) / s.length : 0;
    const compare = this.o.backends.includes("rasterminal");
    const name = compare
      ? this.backend.name === "rasterminal" ? "Rasterminal half-block" : `Cellshade ${this.backend.name}`
      : this.backend.name;
    const display = this.effectiveDisplay();
    const tier = this.backend.name === "half-block" || this.backend.name === "rasterminal"
      ? display.color : describeCaps(display);
    const parts = [
      ` ${name}`, `${this.rollingFps()} fps`,
      this.o.fastWindow && this.view.cellPx ? `size ${this.view.cellPx.w / 2}` : "",
      `${this.view.grid} cells`, `${this.view.capture} px`,
      `conv ${avg("backend").toFixed(1)}ms`, `write ${avg("write").toFixed(1)}ms`,
      `cap→term ${avg("total").toFixed(0)}ms`, `${(avg("bytes") / 1024).toFixed(0)}KB/f`, tier,
      this.paused ? "PAUSED" : "", compare ? "" : this.pacer.describe(),
      compare ? (this.o.backends.length > 1 ? "b switch · i HUD · p pause · q quit" : "i HUD · p pause · q quit") : this.o.htmlFile
        ? "WASD/arrows steer · drag look · wheel zoom · Space time · v VHS · b backend · p pause · q quit"
        : "WASD move · drag/arrows look · b backend · p pause · q quit",
    ].filter(Boolean);
    return parts.join("  │  ");
  }

  private hudBytes(): Uint8Array | null {
    if (!this.term || !this.hudOn || this.term.rows < 2) return null;
    let line = sanitize(this.hudLine());
    // 7-bit terminals: the HUD's separators and arrows must not become mojibake.
    if (this.display.glyphs === "ascii") line = line.replace(/│/g, "|").replace(/→/g, "->").replace(/·/g, "-").replace(/≤/g, "<=").replace(/[^\x20-\x7e]/g, "?");
    line = line.slice(0, this.term.cols).padEnd(this.term.cols);
    if (line === this.hudText) return null;
    this.hudText = line;
    // The two exact half-block encoders look identical. Give each a visible
    // status stripe even when the terminal's tiny font is hard to read.
    let style = this.hudSgr;
    if (this.o.backends.includes("rasterminal")) {
      const bg = this.backend.name === "rasterminal" ? "255;191;92"
        : this.backend.name === "half-block" ? "90;228;207" : "181;173;255";
      style = `\x1b[38;2;18;21;26;48;2;${bg}m`;
    }
    return enc.encode(`\x1b[0m\x1b[${this.term.rows};1H${style}${line}\x1b[0m`);
  }

  private refreshHud() {
    if (!this.term || this.busy || this.quitting || this.resizeTimer || this.clearScreen || !this.grid) return;
    const hud = this.hudBytes();
    if (hud) void this.term.write([this.syncBegin, hud, this.syncEnd]).catch((e) => this.fatal(String(e)));
  }

  // ------------------------------------------------------------------------------------------ input
  private forwardInput(e: TerminalInputEvent) {
    const seq = ++this.inputSeq;
    if ((e.type === "key" && e.down && !e.repeat) || e.type === "look") this.inputTimes.set(seq, now());
    if (this.inputTimes.size > 256) this.inputTimes.delete(this.inputTimes.keys().next().value!);
    this.host.send({ t: "input", seq, event: e });
  }

  private async hostKey(k: HostKey) {
    if (k === "quit") return this.quit();
    if (k === "toggle-hud") {
      this.hudOn = !this.hudOn; this.clearScreen = true; await this.backend.reset(this.grid); return;
    }
    if (k === "repaint") { this.clearScreen = true; await this.backend.reset(this.grid); return; }
    if (k === "pause") {
      this.paused = !this.paused;
      this.forwardInput({ type: "pause", paused: this.paused });
      if (!this.paused) this.grantCredit();
      return;
    }
    if (k === "cycle-backend") {
      if (this.o.backends.length < 2) return;
      this.backendIdx = (this.backendIdx + 1) % this.o.backends.length;
      this.kick();
    }
  }

  // ------------------------------------------------------------------------------------------ lifecycle
  private quit() {
    if (this.quitting) return;
    this.quitting = true;
    if (!this.busy) this.done(); // finish the last synchronized update before restoring the terminal
  }

  private fatal(msg: string) {
    this.errors.push(msg);
    this.quit();
  }

  private timing(samples: typeof this.samples) {
    const warmupFrames = this.o.compare ? samples.filter(x => x.at < (this.measuredAt ?? Infinity)).length
      : Math.min(30, Math.floor(samples.length / 5));
    const s = samples.slice(warmupFrames);
    const col = (k: Exclude<keyof (typeof s)[0], "view">) => s.map((x) => x[k]);
    const span = s.length > 1 ? (s.at(-1)!.at - s[0].at) / 1000 : 0;
    return {
      warmupFrames, emittedFps: round(span > 0 ? (s.length - 1) / span : 0),
      ms: {
        frameInterval: dist(s.slice(1).map((x, i) => x.at - s[i].at)),
        pageRender: dist(col("page")), readback: dist(col("readback")), transfer: dist(col("transfer")),
        unpack: dist(col("unpack")), queue: dist(col("queue")), backend: dist(col("backend")), ipc: dist(col("ipc")), write: dist(col("write")),
        captureToTerminal: dist(col("total")),
      },
      bytesPerFrame: dist(col("bytes")),
      tolerance: dist(col("tol")),
    };
  }

  private summary() {
    const first = this.samples[0];
    const { warmupFrames, ...timing } = this.timing(this.samples);
    const runs: (View & { frames: number } & ReturnType<Session["timing"]>)[] = [];
    for (let start = 0; start < this.samples.length;) {
      const view = this.samples[start].view;
      let end = start + 1;
      while (this.samples[end]?.view === view) end++;
      if (start || end < this.samples.length)
        runs.push({ ...view, frames: end - start, ...this.timing(this.samples.slice(start, end)) });
      start = end;
    }
    const view = first?.view ?? this.view;
    const common = (key: "backend" | "grid" | "frame" | "capture") =>
      runs.some(run => run[key] !== view[key]) ? "mixed" : view[key];
    return {
      workload: { scene: this.o.scene, params: this.o.pageParams, fixedDt: this.o.fixedDt ?? 0, fpsCap: this.o.fps,
        requestedFontSize: this.o.fastWindow?.fontSize, cpuPressurePercent: this.cpuPressurePercent,
        htmlSha256: this.host.htmlSha256, firstGameFrameMs: this.gameLoadMs === undefined ? undefined : round(this.gameLoadMs),
        warmupFrames, nativeEncoder: nativeStatus,
        ...(this.o.compare && { userAgent: this.userAgent, bundleSha256: this.o.compare.bundle,
          measuredMs: this.measuredAt ? round(this.samples.at(-1)!.at - this.measuredAt) : null }),
        // First page update to final output, including warm-up and any waiting between frames.
        allFramesMs: first ? round(this.samples.at(-1)!.at - first.at + first.page + first.total) : null },
      backend: common("backend"), grid: common("grid"), capture: common("capture"), frame: common("frame"),
      runs: runs.length ? runs : undefined, gl: this.gl, sink: this.o.sink,
      terminal: this.term ? { ...this.term.caps, size: `${this.term.cols}x${this.term.rows}`, probeMs: round(this.term.probeMs) } : null,
      display: { color: this.display.color, glyphs: this.display.glyphs, terminal: this.display.terminal, sync: this.display.sync, palette: this.display.paletteSource, reasons: this.display.reasons },
      pacing: { enabled: this.pacer.enabled, level: this.pacer.level, duty: round(this.pacer.duty), bytesPerSec: Math.round(this.pacer.rate), changes: this.paceLog },
      frames: { received: this.received, emitted: this.samples.length, droppedNewestWins: this.dropped, staleGeneration: this.stale },
      transport: { frameWorker: this.frameWorker, workerPack: this.workerPack, adaptiveCredits: this.adaptiveCredits,
        deltaFrames: this.deltaFrames, residualFrames: this.residualFrames,
        gpuDiffFrames: this.gpuDiffFrames, gpuBytesPerFrame: Math.round(this.gpuBytes / Math.max(1, this.received)),
        bytesPerFrame: Math.round(this.wireBytes / Math.max(1, this.received)),
        fullBytesPerFrame: Math.round(this.fullBytes / Math.max(1, this.received)),
        savedPercent: this.fullBytes ? round(100 * (1 - this.wireBytes / this.fullBytes)) : 0 },
      ...timing,
      inputToWriteProxyMs: this.inputLatency.length ? { n: this.inputLatency.length, ...dist(this.inputLatency) } : null,
      resizeRecoveryMs: this.resizeRecoveries.map(round),
      errors: this.errors.slice(0, 10),
    };
  }
}

function round(x: number) { return Number.isFinite(x) ? Math.round(x * 100) / 100 : null; }

let nullFd = -1;
function nullWrite(b: Uint8Array[]): Promise<void> {
  if (nullFd < 0) nullFd = fs.openSync("/dev/null", "w");
  return new Promise((res) => fs.writev(nullFd, b, () => res()));
}
