// Eval page: replays dataset frames through the real OctantFitter (src/sdk/octant.ts) and posts the cell grids
// back. Frames are drawn to the canvas byte-exact (no tone mapping, no colour conversion, no MSAA), so the
// fitter sees precisely what the runtime would have read from the app's framebuffer.
import * as THREE from "three";
import { OctantFitter, type SignalOptions } from "../../src/sdk/octant";

interface Seq { name: string; cols: number; rows: number; cellW: number; cellH: number; width: number; height: number; frames: number }
// three.js reports shader compile errors through console.error without throwing: surface them to the runner.
const origError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  origError(...args);
  void fetch("/log", { method: "POST", body: args.map(String).join(" ").slice(0, 20000) });
};
const meta = await (await fetch("/meta")).json() as { sequences: Seq[]; simplicity: number; hysteresis: number; extra: { penalty?: number; bias?: number }; downsample: number; fx?: SignalOptions; glyphMask?: number[] | null };
// --downsample N: emulate a lower-resolution source raster (e.g. --sample-px 1 = 4x8 px/cell) by box-averaging NxN
// dataset pixels in linear light before the fitter sees them. This is ordered-grid supersampling, i.e. somewhat
// better than the runtime's MSAA, which antialiases geometry edges only.
const ds = meta.downsample;

const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(1);
document.body.appendChild(renderer.domElement);
const gl = renderer.getContext() as WebGL2RenderingContext;
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

try {
  for (const seq of meta.sequences) {
    renderer.setSize(seq.width / ds, seq.height / ds, false);
    const data = new Uint8Array(seq.width * seq.height * 4);
    const tex = new THREE.DataTexture(data, seq.width, seq.height, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, uniforms: { frame: { value: tex } }, depthTest: false, depthWrite: false,
      vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: ds === 1 ? `precision highp float; uniform sampler2D frame; layout(location = 0) out highp vec4 outColor;
        void main() { outColor = texelFetch(frame, ivec2(gl_FragCoord.xy), 0); }` : `precision highp float; uniform sampler2D frame;
        layout(location = 0) out highp vec4 outColor;
        vec3 lin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
        vec3 srgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
        void main() {
          vec3 acc = vec3(0.0);
          for (int j = 0; j < ${ds}; j++) for (int i = 0; i < ${ds}; i++) acc += lin(texelFetch(frame, ivec2(gl_FragCoord.xy) * ${ds} + ivec2(i, j), 0).rgb);
          outColor = vec4(srgb(acc / float(${ds * ds})), 1.0);
        }`,
    });
    const scene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    scene.add(quad);
    const fitter = new OctantFitter(renderer);
    fitter.configure(seq.cols, seq.rows, seq.cellW / ds, seq.cellH / ds, meta.simplicity, meta.hysteresis, meta.extra, meta.fx);
    fitter.setGlyphMask(meta.glyphMask ?? null);
    const out = new Uint8Array(seq.cols * 2 * seq.rows * 4);
    const fitMs: number[] = [];
    for (let i = 0; i < seq.frames; i++) {
      data.set(new Uint8Array(await (await fetch(`/frame/${seq.name}/${i}`)).arrayBuffer()));
      tex.needsUpdate = true;
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      gl.finish();
      const t0 = performance.now();
      const target = fitter.run();
      gl.finish();
      fitMs.push(performance.now() - t0);
      renderer.readRenderTargetPixels(target, 0, 0, seq.cols * 2, seq.rows, out);
      await fetch(`/result/${seq.name}/${i}`, { method: "POST", body: out });
    }
    const samplesMs = [...fitMs];
    fitMs.sort((a, b) => a - b);
    await fetch(`/fit-time/${seq.name}`, { method: "POST", body: JSON.stringify({ p50: (fitMs[(fitMs.length - 1) >> 1] + fitMs[fitMs.length >> 1]) / 2, max: fitMs.at(-1), samplesMs }) });
    fitter.reset();
  }
  await fetch("/done", { method: "POST", body: "ok" });
} catch (e) {
  await fetch("/done", { method: "POST", body: "error: " + String((e as Error).stack ?? e) });
}
