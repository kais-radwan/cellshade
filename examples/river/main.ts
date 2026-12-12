// Adapter for the self-contained 3d-scene river game. The game still owns
// every simulation step, camera, effect and render pass, including VHS.
import type * as THREE from "three";
import type { TerminalBridge, TerminalConfig, TerminalInputEvent } from "../../src/sdk/bridge";
import { blendRiverForest, type RiverForest } from "./forest";

interface River extends RiverForest {
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  pipeline: { setSize(w: number, h: number): void };
  res: THREE.Vector2;
  setQuality(level: number): void;
  setHour(hour: number): void;
}
const params = new URLSearchParams(location.search);
const token = params.get("token");

function fail(error: unknown) {
  const message = String(error).slice(0, 500);
  console.error(message);
  void fetch("/error?token=" + token, { method: "POST", body: message });
}

async function attach(app: River, frame: FrameRequestCallback) {
  const { createTerminalBridge } = await import("../../src/sdk/bridge");
  const { renderer, camera, pipeline } = app;
  const canvas = renderer.domElement;
  // The terminal owns the drag. Synthetic pointers have no browser capture
  // handle, so make the game's capture request a no-op on this hidden canvas.
  canvas.setPointerCapture = () => {};
  let x = 0, y = 0;
  function pointer(type: string, down: boolean) {
    canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true,
      clientX: x, clientY: y, buttons: down ? 1 : 0, bubbles: true, cancelable: true }));
  }
  // Level 1 is the game's native-resolution start. Lock the scale so its
  // adaptive resize cannot change the drawing buffer under an in-flight PBO.
  app.setQuality(params.get("msaa") === "4" ? 0 : 1);
  if (params.has("hour")) app.setHour(Number(params.get("hour")));
  if (params.get("treeLod") === "blend") blendRiverForest(app);
  let fixedDt = 0, paused = false;
  function resize(cfg: TerminalConfig) {
    fixedDt = cfg.fixedDt;
    renderer.setPixelRatio(1);
    renderer.setSize(cfg.width, cfg.height, false);
    pipeline.setSize(cfg.width, cfg.height);
    app.res.set(cfg.width, cfg.height);
    camera.aspect = cfg.displayAspect;
    camera.updateProjectionMatrix();
  }
  function input(e: TerminalInputEvent) {
    if (e.type === "pause" || e.type === "blur") {
      if (e.type === "pause") {
        paused = e.paused;
        if (!paused) queueMicrotask(draw); // a credit may already be waiting
      }
      window.dispatchEvent(new Event("blur"));
      pointer("pointercancel", false);
    } else if (paused) return;
    else if (e.type === "key") {
      window.dispatchEvent(new KeyboardEvent(e.down ? "keydown" : "keyup",
        { code: e.code, repeat: e.repeat, cancelable: true }));
    } else if (e.type === "wheel") {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 * e.delta, cancelable: true }));
    } else if (e.type === "drag") {
      x = canvas.width / 2;
      y = canvas.height / 2;
      pointer(e.down ? "pointerdown" : "pointerup", e.down);
    } else if (e.type === "look") {
      x += 8 * e.dx;
      y += 8 * e.dy;
      pointer("pointermove", true);
    }
  }

  let bridge: TerminalBridge;
  const timer = app.THREE.Timer.prototype;
  const getDelta = timer.getDelta;
  function draw() {
    if (paused || !bridge.canCapture()) return;
    const start = performance.now();
    // Take over just the game's recurring callback. Leave unrelated animation
    // requests alone, including the asynchronous loading sequence.
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = cb => cb === frame ? 0 : raf.call(window, cb);
    try {
      if (fixedDt) timer.getDelta = () => fixedDt;
      if (bridge.profileRender) bridge.profileRender(() => frame(start));
      else frame(start);
      bridge.capture(performance.now() - start);
    } catch (e) { fail(e); }
    finally {
      if (fixedDt) timer.getDelta = getDelta;
      window.requestAnimationFrame = raf;
    }
  }
  bridge = await createTerminalBridge({ renderer, onConfig: resize, onInput: input, onCaptureReady: draw });
}

if (token) {
  const request = window.requestAnimationFrame;
  window.requestAnimationFrame = cb => {
    const app = (window as Window & { __app?: River }).__app;
    if (!app?.setQuality) return request.call(window, cb);
    // setQuality is defined just before the first game frame is scheduled.
    window.requestAnimationFrame = request;
    void attach(app, cb).catch(fail);
    return 0;
  };
  window.addEventListener("error", e => fail(e.message));
  window.addEventListener("unhandledrejection", e => fail(e.reason));
}
