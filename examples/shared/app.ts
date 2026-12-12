// Minimal application shell shared by the examples. The same scene code runs in a normal browser tab
// (window-sized canvas, DOM input) or under Cellshade (host-sized canvas, terminal input via the SDK).
import * as THREE from "three";
import { createTerminalBridge, type TerminalConfig, type TerminalInputEvent } from "../../src/sdk/bridge";

export class InputState {
  held = new Set<string>();
  lookX = 0; // accumulated look deltas, consumed by the app each frame (in "cells")
  lookY = 0;
  paused = false;
  apply(e: TerminalInputEvent) {
    if (e.type === "key") { if (e.down) this.held.add(e.code); else this.held.delete(e.code); }
    else if (e.type === "look") { this.lookX += e.dx; this.lookY += e.dy; }
    else if (e.type === "blur") this.held.clear();
    else if (e.type === "pause") { this.paused = e.paused; this.held.clear(); }
  }
  has(...codes: string[]) { return codes.some((c) => this.held.has(c)); }
}

export interface AppScene {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  update(dt: number, t: number, input: InputState, autopilot: boolean): void;
  resize?(w: number, h: number): void;
  /** False while assets load; lockstep capture waits for it so datasets never contain half-loaded frames. */
  ready?(): boolean;
}

/** Scene parameters arrive on the page URL (e.g. ?model=LittlestTokyo.glb&cam=static). */
export const params = new URLSearchParams(location.search);

export async function runApp(build: (renderer: THREE.WebGLRenderer) => AppScene, antialias = true) {
  const renderer = new THREE.WebGLRenderer({ antialias, powerPreference: "high-performance" });
  renderer.setPixelRatio(1);
  document.body.appendChild(renderer.domElement);
  const app = build(renderer);
  const input = new InputState();
  // Let the standalone browser benchmark observe actual draws after assets
  // load. It runs the normal browser loop without connecting the bridge.
  const compare = params.get("compareChromium") === "1";
  const counter = compare && !params.has("token") ? { canvas: renderer.domElement, frames: 0 } : null;
  if (counter) Object.assign(window, { __sceneDraws: counter });
  let autopilot = compare, fixedDt = 0, configured = false;

  const setSize = (w: number, h: number, aspect = w / h) => {
    renderer.setSize(w, h, false);
    const cam = app.camera;
    if (cam instanceof THREE.PerspectiveCamera) { cam.aspect = aspect; cam.updateProjectionMatrix(); }
    app.resize?.(w, h);
  };

  const bridge = await createTerminalBridge({
    renderer,
    onConfig: (cfg: TerminalConfig) => {
      autopilot = cfg.autopilot;
      fixedDt = cfg.fixedDt;
      setSize(cfg.width, cfg.height, cfg.displayAspect);
      configured = true;
    },
    onInput: (e) => input.apply(e),
    onCaptureReady: params.get("loop") === "raf" ? undefined : () => frame(),
  }).catch((err) => { console.error(err); return null; });

  if (!bridge?.active) {
    // Normal browser presentation: identical scene and simulation, DOM input instead of terminal input.
    const fit = () => { renderer.domElement.style.width = "100%"; renderer.domElement.style.height = "100%"; setSize(innerWidth, innerHeight); };
    window.addEventListener("resize", fit); fit();
    window.addEventListener("keydown", (e: KeyboardEvent) => input.apply({ type: "key", code: e.code, down: true, repeat: e.repeat }));
    window.addEventListener("keyup", (e: KeyboardEvent) => input.apply({ type: "key", code: e.code, down: false }));
    window.addEventListener("blur", () => input.apply({ type: "blur" }));
    let drag = false;
    window.addEventListener("mousedown", () => (drag = true));
    window.addEventListener("mouseup", () => (drag = false));
    window.addEventListener("mousemove", (e: MouseEvent) => { if (drag) input.apply({ type: "look", dx: e.movementX / 8, dy: e.movementY / 8 }); });
  }

  let last = performance.now(), t = 0;
  // Keep simulation and input running at the browser cadence even on a slow
  // terminal. Draw on credit, without waiting up to another vsync or submitting
  // expensive GPU work for a frame the bridge would immediately discard.
  function frame() {
    const start = performance.now();
    let dt = Math.min(0.1, (start - last) / 1000);
    last = start;
    // A browser animation tick can beat the host's config message. Don't let
    // that wall-clock delta leak into the first frame of a lockstep run.
    if (bridge?.active && !configured) return;
    if (compare && app.ready && !app.ready()) return;
    if (fixedDt > 0) {
      // Lockstep: time only moves when this frame will be captured, so frame i is the same on every run.
      if (!bridge?.canCapture() || (app.ready && !app.ready())) return;
      dt = fixedDt;
    }
    if (!input.paused) t += dt;
    app.update(input.paused ? 0 : dt, t, input, autopilot);
    if (bridge?.active && !bridge.canCapture()) return;
    if (bridge?.profileRender) bridge.profileRender(() => renderer.render(app.scene, app.camera));
    else renderer.render(app.scene, app.camera);
    if (counter) counter.frames++;
    bridge?.capture(performance.now() - start);
  }
  renderer.setAnimationLoop(frame);
}

/** Deterministic PRNG so scene layout is reproducible across runs. */
export function rng(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
}

export function canvasTexture(size: number, draw: (g: CanvasRenderingContext2D, s: number) => void, repeat = 1) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  draw(c.getContext("2d")!, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.anisotropy = 4;
  return tex;
}
