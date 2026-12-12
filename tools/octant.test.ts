import { expect, test } from "bun:test";
import * as THREE from "three";
import { ChangedTiles } from "../src/sdk/changes";
import { OctantFitter } from "../src/sdk/octant";

// Record the source seen at draw time, including switches between borrowed
// textures and the canvas. The real materials and render targets run in Bun.
function fixture(allowTiling = true) {
  const original = new THREE.WebGLCubeRenderTarget(64);
  const state = {
    target: original as THREE.WebGLRenderTarget | null, face: 2, level: 1,
    comparisons: [] as THREE.Texture[][],
    draws: [] as THREE.WebGLRenderTarget[],
    inputs: [] as THREE.Texture[], copies: 0, history: [] as number[], fail: false,
    toneMapping: THREE.ACESFilmicToneMapping, autoClear: true, shadowMap: { autoUpdate: true },
    getRenderTarget() { return this.target; },
    getActiveCubeFace() { return this.face; },
    getActiveMipmapLevel() { return this.level; },
    setRenderTarget(target: THREE.WebGLRenderTarget | null, face = 0, level = 0) {
      this.target = target; this.face = face; this.level = level;
    },
    copyFramebufferToTexture() { expect(this.target).toBeNull(); this.copies++; },
    render(scene: THREE.Scene) {
      this.draws.push(this.target!);
      const material = (scene.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>).material;
      if (material.uniforms.currentFrame) state.comparisons.push([material.uniforms.currentFrame.value, material.uniforms.lastFrame.value]);
      if (material.uniforms.src) this.inputs.push(material.uniforms.src.value);
      if (material.uniforms.hasPrev) this.history.push(material.uniforms.hasPrev.value);
      if (this.fail) throw new Error("draw failed");
    },
  };
  const fit = new OctantFitter(state as unknown as THREE.WebGLRenderer, allowTiling);
  fit.configure(11, 7, 2, 4, 0.0004, 0.0008, {}, undefined, "dots");
  return { fit, state, original };
}

test("octant fitting borrows each final texture and copies only canvas frames", () => {
  const { fit, state, original } = fixture();
  const a = new THREE.WebGLRenderTarget(22, 28);
  const b = new THREE.WebGLRenderTarget(22, 28, { samples: 4 });
  let disposed = false;
  a.addEventListener("dispose", () => { disposed = true; });
  const first = fit.run(a);
  const second = fit.run(b);
  expect(first).not.toBe(second);
  expect(fit.run(null)).toBe(first);
  expect(fit.run(a)).toBe(second);
  expect(state.copies).toBe(1);
  expect(state.inputs[0]).toBe(a.texture);
  expect(state.inputs[1]).toBe(b.texture);
  expect(state.inputs[2]).toBeInstanceOf(THREE.FramebufferTexture);
  expect(state.inputs[3]).toBe(a.texture);
  expect(state.history).toEqual([0, 1, 1, 1]);
  expect(state.target).toBe(original);
  expect([state.face, state.level]).toEqual([2, 1]);
  fit.configure(6, 4, 4, 8, 0.0004, 0.0008);
  expect(disposed).toBe(false);
  expect(() => fit.run(a)).toThrow("24x32");
  fit.run(new THREE.WebGLRenderTarget(24, 32));
  expect(state.history.at(-1)).toBe(0);
});

test("one pixel per dot skips the second half-float target, including after reconfiguration", () => {
  const { fit, state } = fixture();
  const passes = () => {
    state.draws.length = 0;
    fit.run();
    return state.draws.map(t => [t.width, t.height, t.textures.length, t.texture.type]);
  };
  const cells = [[11, 7, 2, THREE.UnsignedByteType], [22, 7, 1, THREE.UnsignedByteType]];
  const lab = [22, 28, 1, THREE.HalfFloatType];
  expect(passes()).toEqual([lab, ...cells]);
  fit.configure(11, 7, 4, 8, 0.0004, 0.0008, {}, undefined, "dots");
  expect(passes()).toEqual([[22, 28, 2, THREE.HalfFloatType], lab, ...cells]);
  fit.configure(11, 7, 4, 8, 0.0004, 0.0008);
  const fine = [44, 56, 1, THREE.HalfFloatType];
  expect(passes()).toEqual([fine, fine, ...cells]);
  fit.configure(11, 7, 2, 4, 0.0004, 0.0008, {}, { sharpSigma: 2 }, "dots");
  expect(passes()).toEqual([lab, lab, ...cells]);
  fit.configure(11, 7, 2, 4, 0, 0, {}, {}, "dots");
  expect(passes()).toEqual([lab, ...cells]);
  expect(state.history).toEqual([0, 0, 0, 0, 0]);
});

test("incompatible octant inputs fail before drawing or changing history", () => {
  const { fit, state } = fixture();
  for (const options of [
    { type: THREE.HalfFloatType }, { colorSpace: THREE.SRGBColorSpace },
    { internalFormat: "SRGB8_ALPHA8" }, { count: 2 }, { samples: 4, resolveColorBuffer: false },
  ] satisfies THREE.RenderTargetOptions[]) {
    expect(() => fit.run(new THREE.WebGLRenderTarget(22, 28, options))).toThrow("RGBA8");
  }
  expect(state.inputs.length).toBe(0);
  expect(state.copies).toBe(0);
  fit.run();
  expect(state.history).toEqual([0]);
});

test("the software-renderer fallback keeps both filter passes for dots", () => {
  const { fit, state } = fixture(false);
  fit.run();
  expect(state.draws.filter(t => t.texture.type === THREE.HalfFloatType)).toHaveLength(2);
});

test("a failed capture restores the application's renderer and preserves the last good fit", () => {
  const { fit, state, original } = fixture();
  const previous = fit.run();
  state.fail = true;
  expect(() => fit.run(new THREE.WebGLRenderTarget(22, 28))).toThrow("draw failed");
  expect(state.target).toBe(original);
  expect([state.face, state.level]).toEqual([2, 1]);
  expect(state.toneMapping).toBe(THREE.ACESFilmicToneMapping);
  expect(state.autoClear && state.shadowMap.autoUpdate).toBe(true);
  state.fail = false;
  expect(fit.run()).not.toBe(previous);
  expect(state.history).toEqual([0, 1]);
});

test("change detection samples the two fitted targets before another capture can reuse them", () => {
  const { fit, state, original } = fixture();
  const changes = new ChangedTiles(22, 7);
  const first = fit.run(null, changes);
  expect(state.draws.at(-1)).toBe(fit.changeMap!);
  expect([fit.changeMap?.width, fit.changeMap?.height]).toEqual([2, 1]);
  const second = fit.run(null, changes);
  expect(first).not.toBe(second);
  expect(state.comparisons.at(-1)?.[0]).toBe(second.texture);
  expect(state.comparisons.at(-1)?.[1]).toBe(first.texture);
  expect(state.target).toBe(original);
  fit.configure(6, 4, 4, 8, 0, 0);
  expect(fit.changeMap).toBeNull();
});
