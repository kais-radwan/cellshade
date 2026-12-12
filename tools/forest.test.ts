import { expect, test } from "bun:test";
import * as THREE from "three";
import { blendRiverForest, type RiverTreeVariant } from "../examples/river/forest";
import { riverParams } from "../src/river";

// One variant with the same shared materials and shared mid/reflection
// geometry as River. No browser, game assets or graphics driver required.
function fixture(hue = 0.1, ridge = 100, y = 0) {
  const bark = new THREE.MeshStandardMaterial(), leaf = new THREE.MeshStandardMaterial();
  leaf.onBeforeCompile = shader => { shader.vertexShader += "\n// River wind"; };
  const mesh = (mat: THREE.Material, geometry = new THREE.BoxGeometry()) => {
    const m = new THREE.InstancedMesh(geometry, mat, 1);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3).fill(1), 3);
    return m;
  };
  const midLeaf = mesh(leaf);
  const trees: RiverTreeVariant = {
    near: [mesh(bark), mesh(leaf)], mid: [mesh(bark), midLeaf],
    midR: [mesh(leaf, midLeaf.geometry)], far: [mesh(new THREE.MeshStandardMaterial())],
  };
  trees.near[1].customDepthMaterial = new THREE.MeshDepthMaterial();
  const tree = { sp: "wildcherry", v: 0, x: 0, z: 0, m: new THREE.Matrix4().makeTranslation(0, y, 0),
    tint: new THREE.Color(0.9, 0.6, 0.7), top: y + 1, hue, ridge };
  const forest = { species: { "wildcherry:0": trees }, cellList: [{ list: [tree] }],
    update(_camera: THREE.Camera, _mirror?: THREE.Camera) { throw Error("original update"); } };
  blendRiverForest({ THREE, veg: { forest } });
  const camera = new THREE.PerspectiveCamera(30, 1, 0.25, 7000);
  const mirror = camera.clone();
  const at = (distance: number, targetY = 0) => {
    camera.position.set(0, 0, distance);
    camera.lookAt(0, targetY, 0);
    camera.updateMatrixWorld();
    forest.update(camera, mirror);
    return [trees.near[1], midLeaf, trees.midR[0], trees.far[0]].map(m =>
      m.visible ? m.geometry.attributes.treeFade.getX(0) : 0);
  };
  return { at, trees };
}

test("only the bundled River uses blended trees by default", () => {
  expect(riverParams({ hour: "17.8" })).toEqual({ hour: "17.8", treeLod: "blend" });
  expect(riverParams({}, "my-game.html").treeLod).toBe("original");
  expect(riverParams({ treeLod: "original" }).treeLod).toBe("original");
  expect(() => riverParams({ treeLod: "maybe" })).toThrow("treeLod");
});

test("River trades canopy and trunk coverage continuously in both directions from 76 to 80", () => {
  const { at, trees } = fixture();
  expect(at(76)).toEqual([1, 0, 1, 0]);
  const before = at(77.99), after = at(78.01);
  expect(before[0]).toBeGreaterThan(after[0]);
  expect(before[0] - after[0]).toBeLessThan(0.01);
  for (const [near, mid, reflection] of [before, after]) {
    expect(near).toBeCloseTo(0.5, 1);
    expect(mid).toBe(-near);
    expect(reflection).toBe(1);
  }
  for (const [bark, leaves] of [trees.near, trees.mid]) {
    expect(bark.count).toBe(1);
    expect(leaves.count).toBe(1);
    expect(bark.instanceMatrix).toBe(leaves.instanceMatrix);
    expect(bark.geometry.attributes.treeFade).toBe(leaves.geometry.attributes.treeFade);
    expect(bark.instanceColor!.version).toBe(0);
  }
  expect(at(79.99)[0]).toBeLessThan(0.001);
  expect(at(80)).toEqual([0, 1, 1, 0]);
  expect(trees.near[0].visible).toBe(false);
  expect(at(77.99)).toEqual(before);
});

test("reflections reuse leaf vertices but have independent instance visibility and coverage", () => {
  const { trees, at } = fixture();
  const main = trees.mid[1], water = trees.midR[0];
  expect(main.geometry.index).toBe(water.geometry.index);
  expect(main.geometry.attributes.position).toBe(water.geometry.attributes.position);
  expect(main.geometry.attributes.treeFade).not.toBe(water.geometry.attributes.treeFade);
  expect(main.instanceMatrix).not.toBe(water.instanceMatrix);
  at(78);
  expect(main.geometry.attributes.treeFade.getX(0)).toBeLessThan(0);
  expect(water.geometry.attributes.treeFade.getX(0)).toBe(1);
});

test("River blends the reflected and main canopies into silhouettes and thins only below ridges", () => {
  const { at } = fixture(0.6);
  expect(at(204)).toEqual([0, 1, 1, 0]);
  const [, mid, reflection, far] = at(207);
  expect(mid).toBeCloseTo(0.5, 1);
  expect(reflection).toBe(mid);
  expect(far).toBe(-mid);
  expect(at(210)).toEqual([0, 0, 0, 1]);
  expect(at(326)[3]).toBeCloseTo(0.5, 1);
  expect(at(330)[3]).toBe(0);
  expect(fixture(0.35).at(515)[3]).toBeCloseTo(0.5, 1);
  expect(fixture(0.9).at(207)).toEqual([0, mid, mid, 0]);
  expect(fixture(0.9, -1).at(600)).toEqual([0, 0, 0, 1]);
});

test("a quick pitch keeps reflection-only trees even before River updates its mirror camera", () => {
  const { at } = fixture(0.1, 100, 80);
  expect(at(125, 80)).toEqual([0, 1, 0, 0]);
  expect(at(125, -80)).toEqual([0, 0, 1, 0]);
  expect(at(125, 0)).toEqual([0, 0, 0, 0]);
  expect(at(60, -80)).toEqual([1, 0, 1, 0]); // still casts a shadow
  expect(at(60, 0)).toEqual([1, 0, 0, 0]);
});

test("River keeps wind on shared materials and uses the same canopy mask in the shadow pass", () => {
  const { trees } = fixture();
  const leaf = trees.near[1];
  function compile(material: THREE.Material, instancing: boolean, library: THREE.ShaderLibShader) {
    const shader = { ...library, instancing } as THREE.WebGLProgramParametersWithUniforms;
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    return shader;
  }
  const close = compile(leaf.material, false, THREE.ShaderLib.standard);
  expect(close.vertexShader).toContain("// River wind");
  expect(close.fragmentShader).not.toContain("vTreeFade");
  const canopy = compile(leaf.material, true, THREE.ShaderLib.standard);
  const shadow = compile(leaf.customDepthMaterial!, true, THREE.ShaderLib.depth);
  expect(canopy.vertexShader).toContain("// River wind");
  for (const shader of [canopy, shadow]) {
    expect(shader.vertexShader.match(/attribute float treeFade/g)).toHaveLength(1);
    expect(shader.fragmentShader).toContain("vTreeFade");
    expect(shader.fragmentShader.indexOf("if (vTreeFade")).toBeGreaterThan(shader.fragmentShader.indexOf("#include <alphatest_fragment>"));
  }
});
