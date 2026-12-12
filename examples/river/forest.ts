// The bundled game builds unrelated foliage cards for the near and middle
// models. Swapping them outright can uncover a whole branch in one frame.
import type * as THREE from "three";

type TreeMesh = THREE.InstancedMesh<THREE.BufferGeometry, THREE.Material>;
export interface RiverTreeVariant {
  near: [TreeMesh, TreeMesh]; // trunk, canopy
  mid: [TreeMesh, TreeMesh];
  midR: [TreeMesh]; // water reflection
  far: [TreeMesh]; // solid silhouette
}
interface Tree {
  sp: string; v: number; x: number; z: number; m: THREE.Matrix4; tint: THREE.Color;
  hue: number; top: number; ridge: number;
}
interface Forest {
  cellList: Array<{ list: Tree[] }>;
  species: Record<string, RiverTreeVariant>;
  update(camera: THREE.Camera, mirror?: THREE.Camera): void;
}
export interface RiverForest {
  THREE: typeof THREE;
  veg?: { forest?: Forest };
}

// Use complementary, time-independent pixel masks. Positive thresholds
// keep the low end, negative ones keep the high end. A value of 1 draws
// the unmodified model. Use the same test in the shadow depth shader.
function blendMaterial(material: THREE.Material) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + ":treeFade";
  material.onBeforeCompile = (shader, renderer) => {
    compile.call(material, shader, renderer);
    if (!shader.instancing) return; // riverside trees share these materials
    shader.vertexShader = shader.vertexShader.replace("void main() {", `
      attribute float treeFade;
      flat out float vTreeFade;
      void main() {
        vTreeFade = treeFade;`);
    // River's leaf alpha test uses texture derivatives. Keep the mask
    // after that test in both the colour and depth programs.
    shader.fragmentShader = "flat in float vTreeFade;\n" + shader.fragmentShader.replace("#include <alphahash_fragment>", `
        #include <alphahash_fragment>
        if (vTreeFade < 1.0) {
          float n = fract(52.982 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
          if (vTreeFade > 0.0 ? n >= vTreeFade : n < -vTreeFade) discard;
        }`);
  };
  material.needsUpdate = true;
}

function write(mesh: TreeMesh, tree: Tree, fade: number) {
  const i = mesh.count++;
  mesh.setMatrixAt(i, tree.m);
  mesh.setColorAt(i, tree.tint);
  mesh.geometry.attributes.treeFade.setX(i, fade);
}

function upload(attribute: THREE.BufferAttribute, count: number) {
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count * attribute.itemSize);
  attribute.needsUpdate = true;
}

// Finish the overlap at the original cutoff so we never draw expensive
// models or cast their shadows farther away than River normally would.
function coverage(d2: number, distance: number, width: number) {
  const low = (distance - width) ** 2, high = distance ** 2;
  if (d2 <= low) return 1;
  if (d2 >= high) return 0;
  const t = (high - d2) / (high - low);
  return t * t * (3 - 2 * t);
}

const nearDistance = 80;

function place(v: RiverTreeVariant, p: Tree, d2: number, main: boolean, reflected: boolean) {
  const mid = coverage(d2, 210, 6);
  if (mid > 0) {
    const near = coverage(d2, nearDistance, 4);
    // Near trees can cast shadows into the picture from outside the view.
    if (near > 0) write(v.near[1], p, near);
    if (main && near < 1) write(v.mid[1], p, near > 0 ? -near : mid);
    // The reflection uses one model for both levels, even in the overlap.
    if (reflected) write(v.midR[0], p, mid);
  }
  if (mid === 1) return;

  // River thins the distant forest by hue but always keeps the ridgeline.
  let far = 1;
  if (p.top < p.ridge) {
    if (p.hue > 0.75) return;
    if (p.hue > 0.42) far = coverage(d2, 330, 8);
    else if (p.hue > 0.24) far = coverage(d2, 520, 10);
  }
  if (far > 0) write(v.far[0], p, mid > 0 ? -mid : far);
}

export function blendRiverForest({ THREE, veg }: RiverForest) {
  const forest = veg?.forest;
  if (!forest?.cellList || !forest.species) return;
  const batches: Array<{ mesh: TreeMesh; trunk?: TreeMesh; fade: THREE.InstancedBufferAttribute }> = [];
  const materials = new Set<THREE.Material>();
  const bounds = new Map<RiverTreeVariant, THREE.Sphere>();
  for (const v of Object.values(forest.species)) {
    const sphere = new THREE.Sphere();
    for (const { geometry } of [...v.near, ...v.mid, ...v.far]) {
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
      sphere.union(geometry.boundingSphere!);
    }
    bounds.set(v, sphere);
    // Share the static vertex and index buffers. Reflection instances
    // have their own ordering and therefore need their own fade attribute.
    const source = v.mid[1].geometry;
    const water = new THREE.BufferGeometry().setIndex(source.index);
    for (const [name, attribute] of Object.entries(source.attributes)) water.setAttribute(name, attribute);
    water.boundingSphere = source.boundingSphere;
    v.midR[0].geometry = water;

    for (const parts of [v.near, v.mid, v.midR, v.far]) {
      const mesh = parts[1] ?? parts[0], trunk = parts.length === 2 ? parts[0] : undefined;
      // Trunks use the same transforms and coverage as their canopies.
      // Their original instance colours are already white.
      if (trunk) trunk.instanceMatrix = mesh.instanceMatrix;
      // Slice keeps the array in the game's JS realm when the Chromium
      // benchmark drives it from the parent of a same-origin iframe.
      const data = mesh.instanceMatrix.array.slice(0, mesh.instanceMatrix.count);
      const fade = new THREE.InstancedBufferAttribute(data, 1).setUsage(THREE.DynamicDrawUsage);
      batches.push({ mesh, trunk, fade });
      for (const part of parts) {
        part.geometry.setAttribute("treeFade", fade);
        materials.add(part.material);
        if (part.customDepthMaterial) materials.add(part.customDepthMaterial);
      }
    }
  }
  materials.forEach(blendMaterial);

  // Bound all models together so a changing silhouette cannot cull itself.
  const treeBox = new THREE.Box3();
  const cells = forest.cellList.map(({ list }) => {
    const box = new THREE.Box3();
    const trees = list.map(p => {
      const variant = forest.species[p.sp + ":" + p.v];
      const sphere = bounds.get(variant)!.clone().applyMatrix4(p.m);
      sphere.radius += 2; // allow for the game's wind displacement
      box.union(sphere.getBoundingBox(treeBox));
      return { p, variant, sphere };
    });
    return { box, trees };
  });
  const matrix = new THREE.Matrix4();
  const view = new THREE.Frustum(), reflection = new THREE.Frustum();
  const flipY = new THREE.Vector3(1, -1, 1), ground = new THREE.Vector3();
  forest.update = (camera, mirror) => {
    for (const { mesh } of batches) mesh.count = 0;
    view.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    // River updates the mirror camera later, during the water pass. Derive
    // its current view across y=0 here so a quick drag cannot expose gaps.
    if (mirror) reflection.setFromProjectionMatrix(matrix.scale(flipY));
    const eye = camera.position;
    for (const { box, trees } of cells) {
      const main = view.intersectsBox(box), reflected = !!mirror && reflection.intersectsBox(box);
      // Shadow distance, like the game's LOD selection, is horizontal.
      if (!main && !reflected && box.distanceToPoint(ground.set(eye.x, box.min.y, eye.z)) >= nearDistance) continue;
      for (const { p, variant, sphere } of trees) {
        const dx = p.x - eye.x, dz = p.z - eye.z;
        const d2 = dx * dx + dz * dz;
        const seen = main && view.intersectsSphere(sphere);
        const inWater = reflected && reflection.intersectsSphere(sphere);
        if (seen || inWater || d2 < nearDistance ** 2) place(variant, p, d2, seen, inWater);
      }
    }
    for (const { mesh, trunk, fade } of batches) {
      mesh.visible = mesh.count > 0;
      if (trunk) { trunk.count = mesh.count; trunk.visible = mesh.visible; }
      if (!mesh.visible) continue;
      upload(mesh.instanceMatrix, mesh.count);
      upload(mesh.instanceColor!, mesh.count);
      upload(fade, mesh.count);
    }
  };
}
