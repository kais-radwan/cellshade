// Cellshade SDK (browser side). The application keeps its own loop, renderer and simulation; it calls
// capture() right after its final render pass. Capture uses the canvas or a supplied display target
// (tone mapping, sRGB output and post-processing already applied) with asynchronous PBO readback,
// and sends it only when the host has granted a credit. Without credit, frames are skipped, never queued.
import type { WebGLRenderer, WebGLRenderTarget } from "three";
import {
  FORMAT_OCTANT_CELLS, FORMAT_RGBA8_BOTTOM_UP, FRAME_HEADER_BYTES, softwareRenderer, writeFrameHeader, type HostToPage, type TerminalInputEvent,
} from "../protocol";
import { OctantFitter, PassProfiler } from "./octant";
import { FramePacket } from "./packet";
import { ChangedTiles, type ReadPlan } from "./changes";
import { AdaptiveCredits } from "./credits";
import { openSocket } from "./socket";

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
  /** Optional final 2D RGBA8 target at the configured size. Supply display-encoded sRGB bytes
   *  in a NoColorSpace texture. Octant mode samples the resolved texture directly. Return null
   *  for the canvas. The app owns the target and may reuse it after capture() returns. */
  captureTarget?: () => WebGLRenderTarget | null;
}

export interface TerminalStats { captured: number; skippedNoCredit: number; skippedBusy: number; sent: number }

export interface TerminalBridge {
  readonly active: boolean;
  /** With ?gpuprof=1, wrap the application's draw separately from the fitter. */
  profileRender?: (draw: () => void) => void;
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

/** Returns an inactive bridge when the page is not being driven by Cellshade (normal browser use). */
export async function createTerminalBridge(o: TerminalBridgeOptions): Promise<TerminalBridge> {
  const params = new URLSearchParams(location.search);
  const token = params.get("token");
  if (!token) {
    return { active: false, capture() {}, canCapture: () => false, inputApplied() {}, getStats: () => ({ captured: 0, skippedNoCredit: 0, skippedBusy: 0, sent: 0 }), dispose() {} };
  }
  const gl = o.renderer.getContext() as WebGL2RenderingContext;
  const { ws, worker } = await openSocket(token, !!o.onCaptureReady && params.get("frameWorker") === "1");
  const acquire = "acquire" in ws ? ws.acquire : undefined;
  const packWorker = "configurePack" in ws && params.get("workerPack") === "1" ? ws : null;
  const profile = params.get("gpuprof") === "1" ? new PassProfiler(gl) : null;
  let profiled = 0, readMs = 0, waitMs = 0, overlapped = 0;
  let emptySince = 0, emptyMs = 0, draws = 0;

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
  const driver: string = gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  ws.send(JSON.stringify({
    t: "hello", webgl2: gl instanceof WebGL2RenderingContext, userAgent: navigator.userAgent, frameWorker: worker, workerPack: !!packWorker,
    gl: driver,
  }));

  let credits = 0, generation = 0, frameId = 0, appliedSeq = 0;
  let cfg: TerminalConfig | null = null;
  // Up to MAX_INFLIGHT readbacks at once (frame N+1 renders and reads back while frame N is still on its way), each
  // into its own pixel-pack buffer.
  const MAX_INFLIGHT = 2;
  const packet = new FramePacket();
  let cellDeltas = false;
  let cellResiduals = false;
  // Fences complete in order. A slot stays live until we consume its
  // readback, even across a resize or backend switch.
  const slots = Array.from({ length: MAX_INFLIGHT }, () => ({
    buf: gl.createBuffer()!, bytes: 0, sync: null as WebGLSync | null,
    plan: null as ReadPlan | null, target: null as WebGLRenderTarget | null, gpuBytes: 0, checkMs: 0,
    w: 0, h: 0, gen: 0, t0: 0, issued: 0, renderMs: 0, seq: 0, format: 0,
  }));
  let head = 0, inflight = 0;
  let fitter: OctantFitter | null = null;
  const stats: TerminalStats = { captured: 0, skippedNoCredit: 0, skippedBusy: 0, sent: 0 };
  let changes: ChangedTiles | undefined;
  let adaptive: AdaptiveCredits | undefined;
  const ready = () => !!cfg && credits > 0 && inflight < MAX_INFLIGHT && !adaptive?.holding;
  let kickLoop = () => {
    if (o.onCaptureReady && ready()) queueMicrotask(() => { if (ready()) o.onCaptureReady?.(); });
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") return;
    const m = JSON.parse(ev.data) as HostToPage;
    // One extra credit lets a free PBO be reused while the worker sends a
    // completed frame. The GPU still has at most two readbacks outstanding.
    if (m.t === "credit") { credits = Math.min(MAX_INFLIGHT + Number(worker), credits + 1); kickLoop(); }
    else if (m.t === "config") {
      generation = m.generation;
      adaptive = m.adaptiveCredits ? new AdaptiveCredits() : undefined;
      emptySince = 0;
      packet.reset();
      cellDeltas = !!m.cellDeltas && m.mode === "octant";
      cellResiduals = cellDeltas && !!m.cellResiduals;
      packWorker?.configurePack({ deltas: cellDeltas, residuals: cellResiduals });
      credits = 0; // the host grants fresh credits for the new generation
      cfg = {
        width: m.width, height: m.height, autopilot: m.autopilot, scene: m.scene, mode: m.mode, cols: m.cols, rows: m.rows,
        cellW: m.cellW, cellH: m.cellH, simplicity: m.simplicity, hysteresis: m.hysteresis, fixedDt: m.fixedDt, displayAspect: m.displayAspect,
      };
      const diff = params.get("gpuDiff");
      changes = cfg.mode === "octant" && (diff === "1" || diff === "auto")
        ? new ChangedTiles(2 * cfg.cols, cfg.rows, diff === "auto") : undefined;
      if (cfg.mode === "octant") {
        fitter ??= new OctantFitter(o.renderer, !softwareRenderer(driver));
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

  function issue(f: typeof slots[number], target: WebGLRenderTarget | null) {
    const renderer = o.renderer;
    const before = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), level = renderer.getActiveMipmapLevel();
    const full = f.w * f.h * 4, bytes = full + (changes?.mask.length ?? 0);
    const read = () => {
      if (f.plan && changes) {
        let offset = changes.mask.length;
        for (const r of f.plan) {
          gl.readPixels(r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, offset);
          offset += r.w * r.h * 4;
        }
        renderer.setRenderTarget(fitter!.changeMap);
        gl.readPixels(0, 0, changes.cols, changes.rows, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        f.gpuBytes = offset;
      } else {
        gl.readPixels(0, 0, f.w, f.h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        if (f.gpuBytes) f.gpuBytes += full; // missed prediction
      }
    };
    try {
      renderer.setRenderTarget(target);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, f.buf);
      if (f.bytes !== bytes) {
        gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
        f.bytes = bytes;
      }
      if (profile) profile.time("readPixels", read);
      else read();
      f.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!f.sync) throw new Error("GPU readback fence unavailable");
      gl.flush();
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      renderer.setRenderTarget(before, face, level);
    }
  }

  // Poll the fence with MessageChannel yields: chained setTimeout calls are clamped to >= 4 ms by the browser,
  // which alone would cost a quarter of a 60 fps frame. Fall back to 1 ms timers after ~3 ms of spinning.
  const yielder = new MessageChannel();
  yielder.port1.onmessage = () => poll();
  let pollStart = 0;
  let polling = false;
  const poll = () => {
    polling = false;
    // Fences signal in submission order: deliver every finished readback, oldest first.
    while (inflight) {
      const f = slots[head];
      const st = gl.clientWaitSync(f.sync!, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) {
        if (adaptive?.release(epoch())) kickLoop();
        polling = true;
        if (performance.now() - pollStart < 3) yielder.port2.postMessage(0); else setTimeout(poll, 1);
        return;
      }
      gl.deleteSync(f.sync);
      f.sync = null;
      const valid = st !== gl.WAIT_FAILED && f.gen === generation && ws.readyState === WebSocket.OPEN;
      if (valid && f.plan && changes) {
        const beforeCheck = profile ? epoch() : 0;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, f.buf);
        const covered = changes.check(gl, f.plan, f.gpuBytes);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        if (profile) f.checkMs = epoch() - beforeCheck;
        if (!covered) {
          // Two ping-pong targets for two PBO slots. Keep this slot live
          // until its full retry completes, before the fitter reuses it.
          f.plan = null;
          issue(f, f.target);
          continue;
        }
      }
      f.target = null;
      head = (head + 1) % MAX_INFLIGHT;
      inflight--;
      pollStart = performance.now();
      if (!valid) {
        if (f.gen === generation) changes?.invalidate();
        if (adaptive && !inflight) adaptive.release(Infinity);
        kickLoop();
        continue;
      }
      const bytes = f.w * f.h * 4;
      const pixels = packet.pixels(bytes, cellDeltas && !packWorker, acquire);
      const beforeCopy = profile ? epoch() : 0;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, f.buf);
      if (changes && f.gpuBytes) changes.read(gl, f.plan, pixels, packet.alternating);
      else gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const copied = epoch(), readbackMs = copied - f.t0;
      adaptive?.complete(f.t0, copied, inflight);
      kickLoop();
      if (profile) {
        // Fence age includes queued renders and polling, not just the GPU copy.
        // Partial plans can fetch all their pixels while checking the mask.
        waitMs += beforeCopy - f.issued - f.checkMs;
        readMs += copied - beforeCopy + f.checkMs;
        if (inflight) overlapped++;
        else emptySince = beforeCopy;
        if (++profiled === 60) {
          console.warn(`gpuprof readback: fence age ${(waitMs / 60).toFixed(2)} ms, copy and reconstruction ${(readMs / 60).toFixed(2)} ms, newer capture in flight ${overlapped}/60`);
          profiled = waitMs = readMs = overlapped = 0;
        }
      }
      const message = packet.finish(cellResiduals);
      writeFrameHeader(new DataView(message.buffer, message.byteOffset, FRAME_HEADER_BYTES), {
        delta: message.byteLength !== FRAME_HEADER_BYTES + bytes, residuals: packet.residuals,
        format: f.format, generation: f.gen, frameId: ++frameId, captureTime: f.t0, width: f.w, height: f.h, stride: f.w * 4,
        renderMs: f.renderMs, readbackMs, gpuBytes: f.gpuBytes, inputSeq: f.seq,
      });
      ws.send(message); // copied or transferred before the next readback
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
    profileRender: profile ? draw => {
      // The last fence was observed complete with no newer capture queued.
      // Count zero for overlapping draws. This is not device-wide GPU idle time.
      if (emptySince) {
        emptyMs += epoch() - emptySince;
        emptySince = 0;
      }
      if (++draws === 60) {
        console.warn(`gpuprof empty readback queue to next draw: ${(emptyMs / draws).toFixed(2)} ms/frame`);
        emptyMs = draws = 0;
      }
      profile.time("game", draw);
    } : undefined,
    capture(renderMs = 0) {
      if (!cfg || credits <= 0) { stats.skippedNoCredit++; return; }
      if (inflight >= MAX_INFLIGHT || adaptive?.holding) { stats.skippedBusy++; return; }
      let target = o.captureTarget?.() ?? null;
      const fw = target ? target.width : gl.drawingBufferWidth, fh = target ? target.height : gl.drawingBufferHeight;
      if (fw !== cfg.width || fh !== cfg.height) return; // app has not applied the new size yet
      const t0 = epoch();
      const octant = cfg.mode === "octant" && fitter !== null;
      const plan = changes?.plan() ?? null;
      if (octant) target = fitter!.run(target, plan ? changes : undefined);
      const w = target ? target.width : fw, h = target ? target.height : fh;
      const f = slots[(head + inflight) % MAX_INFLIGHT];
      f.w = w; f.h = h;
      f.plan = plan;
      f.target = plan ? target : null;
      f.gpuBytes = f.checkMs = 0;
      issue(f, target);
      if (profile) { f.issued = epoch(); profile.endFrame(); }
      credits--;
      stats.captured++;
      f.gen = generation; f.t0 = t0; f.renderMs = renderMs; f.seq = appliedSeq;
      f.format = octant ? FORMAT_OCTANT_CELLS : FORMAT_RGBA8_BOTTOM_UP;
      inflight++;
      if (!polling) { polling = true; pollStart = performance.now(); yielder.port2.postMessage(0); }
    },
    canCapture: ready,
    inputApplied(seq: number) { appliedSeq = Math.max(appliedSeq, seq); },
    getStats: () => ({ ...stats }),
    dispose() {
      ws.close();
      inflight = 0;
      for (const slot of slots) { gl.deleteSync(slot.sync); gl.deleteBuffer(slot.buf); }
    },
  };
}
