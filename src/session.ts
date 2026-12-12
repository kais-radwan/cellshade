// Session coordinator: grid/generation management, newest-frame scheduling with credits, backend dispatch,
// ordered output, HUD, input forwarding and measurement.
import fs from "node:fs";
import { glyphMask, uiColor } from "./backends/cells";
import { HalfBlockBackend } from "./backends/halfblock";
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

export type BackendName = "octant" | "half-block" | "glyph-fit" | "aniterm" | "capture";

export interface SessionOptions {
  backends: BackendName[]; // first is active; `b` cycles
  scene: string;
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
  autopilot: boolean;
  logDir: string;
  statsFile?: string;
  colors?: string; // auto | truecolor | 256 | 16 | 8 | mono
  displayGlyphs?: string; // auto | octant | legacy13 | quadrant | halfblock | ascii
  pace?: boolean; // opt in to trading picture quality for throughput
  dither?: boolean; // ordered dithering between palette colours (default: on for 16/8 colours)
}

interface Pending { buf: Uint8Array; h: FrameHeader; recvAt: number }

const enc = new TextEncoder();
const SYNC_BEGIN = enc.encode("\x1b[?2026h");
const SYNC_END = enc.encode("\x1b[0m\x1b[?2026l");
const RESET = enc.encode("\x1b[0m");
const EMPTY = new Uint8Array(0);
const now = () => performance.timeOrigin + performance.now();

function pct(xs: number[], p: number) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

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
  private wireBytes = 0;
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
  private emitTimes: number[] = [];
  private samples: { at: number; page: number; readback: number; transfer: number; queue: number; backend: number; ipc: number; write: number; total: number; bytes: number; tol: number }[] = [];
  private appliedTol = -1;
  private inputLatency: number[] = [];
  private received = 0;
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
        onHostKey: (k) => this.hostKey(k),
        onResize: () => this.scheduleRegrid(),
        onCellSize: () => this.scheduleRegrid(),
      };
      const overrides = { colors: this.o.colors, glyphs: this.o.displayGlyphs };
      this.term = this.o.fastWindow
        ? new (await import("./fast/window")).FastTerminal(handlers, this.o.fastWindow, overrides)
        : new TerminalSession(handlers, overrides);
    }
    this.host = new PageHost(`examples/${this.o.scene}/main.ts`, {
      onHello: (m) => { this.gl = sanitize(m.gl); this.applyConfig(); },
      onFrame: (b) => this.onFrame(b),
      onClose: () => { if (!this.quitting) this.fatal("page disconnected"); },
      onError: (m) => this.errors.push(sanitize(m)),
    }, `${this.o.logDir}/chromium.log`, this.o.pageParams);

    let hudTimer: ReturnType<typeof setInterval> | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.host.start();
      this.host.launchBrowser(this.o.angle);
      this.backend = await this.getBackend(this.o.backends[0]);
      if (this.term) {
        await this.term.start();
        this.applyDisplay(this.term.display);
      } else this.applyDisplay(this.display);
      await this.applyRegrid();
      this.startedAt = now();
      if (this.o.seconds) timeout = setTimeout(() => this.quit(), this.o.seconds! * 1000 + 3000);
      hudTimer = setInterval(() => this.refreshHud(), 250);
      await this.finished;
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
    b = name === "capture" ? new CaptureBackend(this.o.capture!.outDir, this.o.capture!.raster, { scene: this.o.scene, params: this.o.pageParams ?? {}, fixedDt: this.o.fixedDt })
      : name === "octant" ? new OctantBackend(this.o.samplePx, this.o.tolerance, this.o.simplicity, this.o.hysteresis, this.o.sampling)
      : name === "half-block" ? new HalfBlockBackend(this.o.ss, this.o.tolerance)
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
    this.grid = { cols, rows, top: Math.floor((availRows - rows) / 2), left: Math.floor((availCols - cols) / 2) };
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
    this.clearScreen = true;
    this.applyConfig();
  }

  private applyConfig() {
    if (!this.host.connected || !this.grid) return;
    const r = this.backend.cellRaster(this.grid);
    const oc = this.backend instanceof OctantBackend ? this.backend : null;
    this.host.send({
      t: "config", generation: this.generation, width: this.capture.w, height: this.capture.h, autopilot: this.o.autopilot,
      scene: this.o.scene, mode: this.pageMode, cols: this.grid.cols, rows: this.grid.rows, cellW: r.w, cellH: r.h,
      simplicity: oc?.simplicity ?? 0, hysteresis: oc?.hysteresis ?? 0, fixedDt: this.o.fixedDt ?? 0,
      displayAspect: this.displayAspect(),
      // Monochrome re-dithers the sub-cells on the host, so it wants the most faithful 2-colour fit.
      glyphMask: glyphMask(this.display.color === "mono" ? "octant" : this.display.glyphs),
      sampleGrid: oc?.sampleGrid,
      cellDeltas: !!oc && process.env.TT_DELTA !== "0",
    });
    this.grantCredit();
  }

  // ------------------------------------------------------------------------------------------ frames
  /** Frames the page may have in flight: two for fast backends (frame N+1 renders and reads back while frame N travels
   *  and converts), one for slow ones, whose credits are timed to their conversion instead. */
  private get pipelineDepth() {
    if (this.o.fixedDt) return 1; // never overwrite a lockstep frame
    if (process.env.TT_DEPTH) return +process.env.TT_DEPTH; // A/B testing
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
    if (h.delta) this.deltaFrames++;
    if (h.generation !== this.generation || h.format !== this.frame.format || h.width !== this.frame.w || h.height !== this.frame.h) {
      this.stale++; return;
    }
    try { buf = this.decoder.decode(buf, h); } catch (e) { this.fatal(String(e)); return; }
    const sent = this.credits.shift();
    if (sent !== undefined) {
      const lat = recvAt - sent;
      this.creditLatencyMs = this.creditLatencyMs ? this.creditLatencyMs * 0.8 + lat * 0.2 : lat;
    }
    if (this.slot) this.dropped++; // newest frame wins; never queue more than one
    this.slot = { buf, h, recvAt };
    this.kick();
  }

  private kick() {
    if (!this.busy && !this.quitting) void this.processLoop();
  }

  private async processLoop() {
    this.busy = true;
    try {
      while (!this.quitting) {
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
    const t2 = now();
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
      at: t2, page: p.h.renderMs, readback: p.h.readbackMs,
      transfer: p.recvAt - (p.h.captureTime + p.h.readbackMs), queue: t0 - p.recvAt,
      backend: backendMs, ipc: t1 - t0 - backendMs, write: t2 - t1, total: t2 - p.h.captureTime, bytes, tol,
    });
    if (this.samples.length > 20000) this.samples.splice(0, 10000);
    for (const [seq, t] of this.inputTimes) {
      if (seq <= p.h.inputSeq) { this.inputLatency.push(t2 - t); this.inputTimes.delete(seq); }
    }
    if (this.o.seconds && t2 - this.startedAt > this.o.seconds * 1000) this.quit();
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
    const s = this.samples.slice(-30);
    const avg = (k: keyof (typeof s)[0]) => s.length ? s.reduce((a, x) => a + x[k], 0) / s.length : 0;
    const name = this.backend.name;
    const parts = [
      ` ${name}`, describeCaps(this.effectiveDisplay()), `${this.grid.cols}x${this.grid.rows}`, `${this.rollingFps()} fps`,
      `conv ${avg("backend").toFixed(1)}ms`, `cap→term ${avg("total").toFixed(0)}ms`, `${(avg("bytes") / 1024).toFixed(0)}KB/f`,
      this.pacer.describe(), this.paused ? "PAUSED" : "", `WASD move · drag/arrows look · b backend · p pause · q quit`,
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
    return enc.encode(`\x1b[0m\x1b[${this.term.rows};1H${this.hudSgr}${line}\x1b[0m`);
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
      this.hudOn = !this.hudOn; this.clearScreen = true; this.backend.reset(this.grid); return;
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
      const name = this.o.backends[this.backendIdx];
      this.hudText = "";
      this.backend = await this.getBackend(name);
      this.regridPending = true;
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

  private summary() {
    const s = this.samples.slice(Math.min(30, Math.floor(this.samples.length / 5))); // drop warm-up
    const col = (k: keyof (typeof s)[0]) => s.map((x) => x[k]);
    const dist = (xs: number[]) => ({ p50: round(pct(xs, 50)), p95: round(pct(xs, 95)), p99: round(pct(xs, 99)) });
    const span = s.length > 1 ? (s.at(-1)!.at - s[0].at) / 1000 : 0;
    return {
      backend: this.backend?.description, grid: this.grid && `${this.grid.cols}x${this.grid.rows}`,
      capture: `${this.capture.w}x${this.capture.h}`, frame: `${this.frame.w}x${this.frame.h}`, gl: this.gl, sink: this.o.sink,
      terminal: this.term ? { ...this.term.caps, size: `${this.term.cols}x${this.term.rows}`, probeMs: round(this.term.probeMs) } : null,
      display: { color: this.display.color, glyphs: this.display.glyphs, terminal: this.display.terminal, sync: this.display.sync, palette: this.display.paletteSource, reasons: this.display.reasons },
      pacing: { enabled: this.pacer.enabled, level: this.pacer.level, duty: round(this.pacer.duty), bytesPerSec: Math.round(this.pacer.rate), changes: this.paceLog },
      frames: { received: this.received, emitted: this.samples.length, droppedNewestWins: this.dropped, staleGeneration: this.stale },
      transport: { deltaFrames: this.deltaFrames, bytesPerFrame: Math.round(this.wireBytes / Math.max(1, this.received)) },
      emittedFps: round(span > 0 ? (s.length - 1) / span : 0),
      ms: {
        pageRender: dist(col("page")), readback: dist(col("readback")), transfer: dist(col("transfer")),
        queue: dist(col("queue")), backend: dist(col("backend")), ipc: dist(col("ipc")), write: dist(col("write")),
        captureToTerminal: dist(col("total")),
      },
      bytesPerFrame: dist(col("bytes")),
      tolerance: dist(col("tol")),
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
