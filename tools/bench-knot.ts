#!/usr/bin/env bun
// Shared untextured fixture for renderers without Draco or scene-graph support.
// One identity node with 16 solid-color primitives. No external model download.
import fs from "node:fs";
import path from "node:path";
import * as THREE from "three";
import { streamDigest } from "./bench-util";

const geometry = new THREE.TorusKnotGeometry(1, 0.31, 256, 32).toNonIndexed();
const materials = [], primitives = [], accessors = [], bufferViews = [], chunks: Buffer[] = [];
const palette: number[] = [];
const groups = 16, count = geometry.getAttribute("position").count / groups;
let offset = 0;
for (let i = 0; i < groups; i++) {
  const color = new THREE.Color().setHSL(i / groups, 0.8, 0.55, THREE.SRGBColorSpace);
  const rgb = color.getHex(THREE.SRGBColorSpace);
  palette.push(rgb >> 16, (rgb >> 8) & 255, rgb & 255);
  materials.push({ pbrMetallicRoughness: { baseColorFactor: [...color.toArray(), 1], metallicFactor: 0 },
    extensions: { KHR_materials_unlit: {} } });
  const attributes: Record<string, number> = {};
  for (const name of ["position", "normal"]) {
    const array = geometry.getAttribute(name).array.subarray(i * count * 3, (i + 1) * count * 3);
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const box = new THREE.Box3().setFromArray(array);
    attributes[name.toUpperCase()] = accessors.length;
    accessors.push({ bufferView: bufferViews.length, componentType: 5126, count, type: "VEC3",
      min: box.min.toArray(), max: box.max.toArray() });
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    chunks.push(bytes);
    offset += bytes.length;
  }
  primitives.push({ attributes, material: i });
}
const json = JSON.stringify({ asset: { version: "2.0" }, extensionsUsed: ["KHR_materials_unlit"],
  scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives }], materials,
  accessors, bufferViews, buffers: [{ byteLength: offset }] });
const header = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const data = Buffer.concat([Buffer.from("glTF"), u32(2), u32(28 + header.length + offset),
  u32(header.length), Buffer.from("JSON"), header, u32(offset), Buffer.from("BIN\0"), ...chunks]);
const dest = path.resolve(import.meta.dir, "../.eval/assets/benchmark-knot.glb");
fs.mkdirSync(path.dirname(dest), { recursive: true });
if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(data)) fs.writeFileSync(dest, data, { flag: "wx" });
// xRenderEngine has no GLB reader. Reuse the exact GLB binary chunk plus
// the primitive palette in display RGB, without triangulating or welding.
const raw = path.resolve(import.meta.dir, "../.cache/bench/knot-xre.bin");
fs.mkdirSync(path.dirname(raw), { recursive: true });
fs.writeFileSync(raw, Buffer.concat([Buffer.from(palette), ...chunks]));
console.log(dest, count * groups / 3, "triangles", streamDigest([data]));
