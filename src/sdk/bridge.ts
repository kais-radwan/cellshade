// three-terminal SDK (browser side). The application keeps its own loop, renderer and simulation; it calls
// capture() right after its final render pass. Capture reads the default framebuffer (what a browser user
// would see: tone mapping, sRGB output and post-processing already applied) through an async PBO readback,
// and sends it only when the host has granted a credit. Without credit, frames are skipped, never queued.
import type { WebGLRenderer, WebGLRenderTarget } from "three";
import {
  FORMAT_OCTANT_CELLS, FORMAT_RGBA8_BOTTOM_UP, FRAME_HEADER_BYTES, writeFrameHeader, type HostToPage, type TerminalInputEvent,
} from "../protocol";
import { OctantFitter } from "./octant";
import { FramePacket } from "./packet";

export type { TerminalInputEvent };

/** width/height: the size the app must render at. In "octant" mode the SDK reduces that frame to glyph cells
 *  on the GPU before readback, so only (2 * cols) x rows pixels cross to the host. */
export interface TerminalConfig {
  width: number; height: number; autopilot: boolean; scene: string;
  mode: "rgba" | "octant"; cols: number; rows: number; cellW: number; cellH: number; simplicity: number; hysteresis: number;
  fixedDt: number;
  /** Physical aspect ratio of the picture as displayed; set camera.aspect to this, not width / height. */
  displayAspect: number;
}

export interface TerminalBridgeOptions {
  renderer: WebGLRenderer;
  /** Called when the host needs a different capture size (terminal resize / backend change). */
  onConfig: (cfg: TerminalConfig) => void;
  onInput?: (event: TerminalInputEvent) => void;
  /** Optional wake-up for apps that can draw immediately when a credit or readback slot becomes available. */
  onCaptureReady?: () => void;
  /** Read this target instead of the default framebuffer (apps that finish into their own target). */
  captureTarget?: () => WebGLRenderTarget | null;
}

export interface TerminalStats { captured: number; skippedNoCredit: number; skippedBusy: number; sent: number }

export interface TerminalBridge {
  readonly active: boolean;
  /** Non-blocking; may drop the frame. Pass the time spent on update+render for diagnostics. */
  capture(renderMs?: number): void;
  /** True when capture() would actually capture now (credit available, nothing in flight, size applied). */
  canCapture(): boolean;
  /** Highest input sequence the app has applied; stamped into the next captured frame. */
  inputApplied(seq: number): void;
  getStats(): TerminalStats;
  dispose(): void;
}

const epoch = () => performance.timeOrigin + performance.now();

/** Returns an inactive bridge when the page is not being driven by three-terminal (normal browser use). */
export async function createTerminalBridge(o: TerminalBridgeOptions): Promise<TerminalBridge> {
  const token = new URLSearchParams(location.search).get("token");
  if (!token) {
    return { active: false, capture() {}, canCapture: () => false, inputApplied() {}, getStats: () => ({ captured: 0, skippedNoCredit: 0, skippedBusy: 0, sent: 0 }), dispose() {} };
  }
  const gl = o.renderer.getContext() as WebGL2RenderingContext;
  const ws = new WebSocket(`ws://${location.host}/ws?token=${token}`);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws failed")); });

  // Headless Chromium hides the page console: forward warnings and errors to the host's .logs/page.log.
  for (const level of ["warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "log", level, message: args.map(String).join(" ").slice(0, 8000) }));
    };
  }
  addEventListener("error", (e) => console.error("uncaught:", (e as ErrorEvent).message));

  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  ws.send(JSON.stringify({
    t: "hello", webgl2: gl instanceof WebGL2RenderingContext, userAgent: navigator.userAgent,
    gl: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
  }));

  let credits = 0, generation = 0, frameId = 0, appliedSeq = 0;
  let cfg: TerminalConfig | null = null;
  // Up to MAX_INFLIGHT readbacks at once (frame N+1 renders and reads back while frame N is still on its way), each
  // into its own pixel-pack buffer.
  const MAX_INFLIGHT = 2;
  let pbos: { buf: WebGLBuffer; bytes: number; busy: boolean }[] = [];
  const packet = new FramePacket();
  let cellDeltas = false;
  type Inflight = { sync: WebGLSync; pbo: (typeof pbos)[0]; w: number; h: number; gen: number; t0: number; renderMs: number; seq: number; format: number };
  const inflight: Inflight[] = []; // oldest first
  let fitter: OctantFitter | null = null;
  const stats: TerminalStats = { captured: 0, skippedNoCredit: 0, skippedBusy: 0, sent: 0 };
  const ready = () => !!cfg && credits > 0 && inflight.length < MAX_INFLIGHT;
  let kickLoop = () => {
    if (o.onCaptureReady && ready()) queueMicrotask(() => { if (ready()) o.onCaptureReady?.(); });
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") return;
    const m = JSON.parse(ev.data) as HostToPage;
    // The host keeps at most MAX_INFLIGHT credits out (one for slow backends); never accumulate beyond that.
    if (m.t === "credit") { credits = Math.min(MAX_INFLIGHT, credits + 1); kickLoop(); }
    else if (m.t === "config") {
      generation = m.generation;
      packet.reset();
      cellDeltas = !!m.cellDeltas && m.mode === "octant";
      credits = 0; // the host grants fresh credits for the new generation
      cfg = {
        width: m.width, height: m.height, autopilot: m.autopilot, scene: m.scene, mode: m.mode, cols: m.cols, rows: m.rows,
        cellW: m.cellW, cellH: m.cellH, simplicity: m.simplicity, hysteresis: m.hysteresis, fixedDt: m.fixedDt, displayAspect: m.displayAspect,
      };
      if (cfg.mode === "octant") {
        fitter ??= new OctantFitter(o.renderer);
        fitter.configure(cfg.cols, cfg.rows, cfg.cellW, cfg.cellH, cfg.simplicity, cfg.hysteresis, {}, undefined, m.sampleGrid ?? "fine");
        fitter.setGlyphMask(m.glyphMask ?? null);
      }
      o.onConfig(cfg);
      kickLoop();
    } else if (m.t === "input") {
      o.onInput?.(m.event);
      appliedSeq = Math.max(appliedSeq, m.seq);
    }
  };
  ws.onclose = () => { credits = 0; };

  // Poll the fence with MessageChannel yields: chained setTimeout calls are clamped to >= 4 ms by the browser,
  // which alone would cost a quarter of a 60 fps frame. Fall back to 1 ms timers after ~3 ms of spinning.
  const yielder = new MessageChannel();
  yielder.port1.onmessage = () => poll();
  let pollStart = 0;
  let polling = false;
  const poll = () => {
    polling = false;
    // Fences signal in submission order: deliver every finished readback, oldest first.
    while (inflight.length) {
      const f = inflight[0];
      const st = gl.clientWaitSync(f.sync, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) {
        polling = true;
        if (performance.now() - pollStart < 3) yielder.port2.postMessage(0); else setTimeout(poll, 1);
        return;
      }
      inflight.shift();
      gl.deleteSync(f.sync);
      f.pbo.busy = false;
      kickLoop();
      pollStart = performance.now();
      if (st === gl.WAIT_FAILED || f.gen !== generation || ws.readyState !== WebSocket.OPEN) continue;
      const bytes = f.w * f.h * 4;
      const pixels = packet.pixels(bytes, cellDeltas);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, f.pbo.buf);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const readbackMs = epoch() - f.t0;
      const message = packet.finish();
      writeFrameHeader(new DataView(message.buffer, message.byteOffset, FRAME_HEADER_BYTES), {
        delta: message.byteLength !== FRAME_HEADER_BYTES + bytes,
        format: f.format, generation: f.gen, frameId: ++frameId, captureTime: f.t0, width: f.w, height: f.h, stride: f.w * 4,
        renderMs: f.renderMs, readbackMs, inputSeq: f.seq,
      });
      ws.send(message); // copies: the buffer is free for the next frame
      stats.sent++;
    }
  };

  // Experimental (page URL ?loop=credit, i.e. `--param loop=credit`): run the app's frame callbacks as soon as a capture
  // is possible (credit + free readback slot) instead of on the next vsync rAF. requestAnimationFrame itself is replaced,
  // so three's setAnimationLoop and games that call rAF directly both follow the host's credits.
  if (new URLSearchParams(location.search).get("loop") === "credit") {
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1, scheduled = false, retry: ReturnType<typeof setTimeout> | null = null;
    const ch = new MessageChannel();
    kickLoop = () => { if (!scheduled && queue.size && ready()) { scheduled = true; ch.port2.postMessage(0); } };
    ch.port1.onmessage = () => {
      scheduled = false;
      if (!ready() || !queue.size) return;
      const cbs = [...queue.values()];
      queue.clear();
      const before = stats.captured, t = performance.now();
      for (const cb of cbs) cb(t);
      if (stats.captured > before) kickLoop();
      // the frame did not capture (new size not applied yet, assets loading): try again shortly, not in a tight loop
      else if (!retry) retry = setTimeout(() => { retry = null; kickLoop(); }, 4);
    };
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { const id = nextId++; queue.set(id, cb); kickLoop(); return id; };
    window.cancelAnimationFrame = (id: number) => { queue.delete(id); };
  }

  // Nobody looks at the page itself: keep the canvas out of the compositor (no per-frame present / MSAA resolve for
  // display). Rendering into its drawing buffer and reading it back are unaffected.
  if (new URLSearchParams(location.search).get("showcanvas") !== "1") o.renderer.domElement.style.display = "none";

  return {
    active: true,
    capture(renderMs = 0) {
      if (!cfg || credits <= 0) { stats.skippedNoCredit++; return; }
      if (inflight.length >= MAX_INFLIGHT) { stats.skippedBusy++; return; }
      let target = o.captureTarget?.() ?? null;
      const fw = target ? target.width : gl.drawingBufferWidth, fh = target ? target.height : gl.drawingBufferHeight;
      if (fw !== cfg.width || fh !== cfg.height) return; // app has not applied the new size yet
      const t0 = epoch();
      const octant = cfg.mode === "octant" && fitter !== null;
      if (octant) target = fitter!.run();
      const w = target ? target.width : fw, h = target ? target.height : fh;
      const bytes = w * h * 4;
      // a free buffer of the right size (buffers of an old size are dropped once idle)
      pbos = pbos.filter((b) => b.busy || b.bytes === bytes || (gl.deleteBuffer(b.buf), false));
      let pbo = pbos.find((b) => !b.busy);
      if (!pbo) {
        pbo = { buf: gl.createBuffer()!, bytes, busy: false };
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo.buf);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        pbos.push(pbo);
      }
      const prevTarget = o.renderer.getRenderTarget();
      o.renderer.setRenderTarget(target); // through three's state cache, so it stays consistent
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo.buf);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
      gl.flush();
      o.renderer.setRenderTarget(prevTarget);
      credits--;
      stats.captured++;
      pbo.busy = true;
      inflight.push({ sync, pbo, w, h, gen: generation, t0, renderMs, seq: appliedSeq, format: octant ? FORMAT_OCTANT_CELLS : FORMAT_RGBA8_BOTTOM_UP });
      if (!polling) { polling = true; pollStart = performance.now(); yielder.port2.postMessage(0); }
    },
    canCapture: ready,
    inputApplied(seq: number) { appliedSeq = Math.max(appliedSeq, seq); },
    getStats: () => ({ ...stats }),
    dispose() { ws.close(); for (const b of pbos) gl.deleteBuffer(b.buf); },
  };
}
