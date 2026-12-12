// Runs in the parent of a normal, same-origin scene. No terminal token, GPU
// fitter, control socket, adapted animation loop or per-frame readback.
import type { BrowserConfig } from "./chromium-bench";
import { blendRiverForest, type RiverForest } from "../examples/river/forest";

interface SceneWindow extends Window {
  __sceneDraws?: { canvas: HTMLCanvasElement; frames: number };
  __app?: RiverForest & {
    ready: boolean; lastInfo: object; renderer: { domElement: HTMLCanvasElement };
    setHour(h: number): void; setQuality(q: number): void;
  };
}

let finished = false;
function finish(data: unknown) {
  if (finished) return;
  finished = true;
  void fetch("result", { method: "POST", body: JSON.stringify(data) });
}

async function observe() {
  const cfg: BrowserConfig = await (await fetch("config")).json();
  const frame = document.createElement("iframe");
  frame.width = String(cfg.width);
  frame.height = String(cfg.height);
  frame.src = "scene?" + new URLSearchParams(cfg.params);
  document.body.appendChild(frame);
  const child = frame.contentWindow as SceneWindow;
  frame.onload = () => {
    child.addEventListener("error", e => finish({ error: e.message }));
    child.addEventListener("unhandledrejection", e => finish({ error: String(e.reason) }));
  };

  let gl: WebGL2RenderingContext | null = null;
  let gpu = "", lastDraw: number | object | undefined;
  let readyAt: number | undefined;
  const stamps: number[] = [];
  // Synchronize only at the boundaries. A synchronous one-pixel read waits
  // for prior WebGL commands without allowing more rAFs to queue behind them.
  function drain(g: WebGL2RenderingContext) {
    g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(4));
    if (g.getError() !== g.NO_ERROR || g.isContextLost()) throw new Error("Standalone WebGL draw or read failed");
    return performance.now();
  }
  // The same-origin parent and child share animation ticks. Require evidence
  // of a new draw. An idle rAF callback is not a rendered frame.
  function tick() {
    if (finished) return;
    const app = child.__app, scene = child.__sceneDraws;
    const draw = cfg.html ? app?.ready && app.lastInfo : scene?.frames;
    if (!draw || draw === lastDraw) return requestAnimationFrame(tick);
    lastDraw = draw;
    if (!gl) {
      if (cfg.html) {
        // The standalone build has public controls for its adaptive scale and time of day.
        app!.setQuality(cfg.params.msaa === "4" ? 0 : 1);
        if (cfg.params.hour !== undefined) app!.setHour(Number(cfg.params.hour));
        if (cfg.params.treeLod === "blend") blendRiverForest(app!);
      }
      const canvas = cfg.html ? app!.renderer.domElement : scene!.canvas;
      gl = canvas.getContext("webgl2");
      if (!gl) throw new Error("WebGL 2 unavailable in standalone Chromium");
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      gpu = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      if (child.devicePixelRatio !== 1 || child.innerWidth !== cfg.width || child.innerHeight !== cfg.height ||
          innerWidth < cfg.width || innerHeight < cfg.height || child.document.hidden)
        throw new Error("Standalone scene viewport differs from the capture");
      readyAt = performance.now();
      return requestAnimationFrame(tick);
    }
    if (gl.isContextLost() || gl.drawingBufferWidth !== cfg.width || gl.drawingBufferHeight !== cfg.height)
      throw new Error(`Standalone framebuffer changed to ${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`);
    const now = performance.now();
    if (now - readyAt! < cfg.warmupMs) return requestAnimationFrame(tick);
    if (!stamps.length) stamps.push(drain(gl));
    else if (now - stamps[0] < cfg.durationMs) stamps.push(now);
    else {
      const end = drain(gl);
      stamps.push(end);
      finish({ gl: gpu, userAgent: navigator.userAgent, stamps, drainMs: end - now,
        width: gl.drawingBufferWidth, height: gl.drawingBufferHeight });
      return;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

window.addEventListener("error", e => finish({ error: e.message }));
observe().catch(e => finish({ error: String(e) }));
