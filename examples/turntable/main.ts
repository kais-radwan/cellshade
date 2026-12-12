// Common rest-pose benchmark for GLB viewers. Keep the animated glTF demo independent.
import * as THREE from "three";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { params, runApp } from "../shared/app";

runApp(() => {
  const camera = new THREE.PerspectiveCamera(60);
  const scene = new THREE.Scene(), center = new THREE.Vector3();
  const loader = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath("/draco/gltf/"));
  let radius = 0;
  loader.load("/assets/" + (params.get("model") ?? "LittlestTokyo.glb"), ({ scene: model }) => {
    model.traverse(o => { if ((o as THREE.Light).isLight) o.visible = false; });
    scene.add(model, new THREE.AmbientLight(0xffffff, Math.PI * 0.85));
    // Distance is twice the half-diagonal of the model bounds. No animation, shadows or environment map.
    const box = new THREE.Box3().setFromObject(model, true);
    box.getCenter(center);
    radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    camera.near = radius * 0.01;
    camera.far = radius * 20;
    camera.updateProjectionMatrix();
  }, undefined, e => console.error("turntable model load failed", e));

  return {
    scene, camera, ready: () => radius > 0,
    update(_dt, t) {
      const theta = 0.8 * t;
      camera.position.set(2 * radius * Math.sin(theta), 0, 2 * radius * Math.cos(theta)).add(center);
      camera.lookAt(center);
    },
  };
}, false); // one raster sample per half-block
