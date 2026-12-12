// Generic glTF viewer: any model, set up the way typical three.js examples do (RoomEnvironment IBL, ACES,
// a key light with shadows, the model's own animations). Used to test terminal output on third-party content.
//   ?model=LittlestTokyo.glb   file under .eval/assets/ (served at /assets/)
//   ?cam=static                fixed camera (animations still run)
//   ?orbit=1.0                 orbit distance multiplier
import * as THREE from "three";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { params, runApp } from "../shared/app";

runApp((renderer) => {
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xbfc4cc);
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.05, 2000);
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  scene.add(key, key.target);

  const center = new THREE.Vector3();
  let radius = 1, mixer: THREE.AnimationMixer | null = null, loaded = false;
  const draco = new DRACOLoader().setDecoderPath("/draco/gltf/");
  new GLTFLoader().setDRACOLoader(draco).load(`/assets/${params.get("model") ?? "LittlestTokyo.glb"}`, (gltf) => {
    const model = gltf.scene;
    model.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = o.receiveShadow = true; } });
    scene.add(model);
    const sphere = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere());
    center.copy(sphere.center); radius = sphere.radius;
    key.position.copy(center).add(new THREE.Vector3(radius, radius * 1.6, radius * 0.8));
    key.target.position.copy(center);
    const cam = key.shadow.camera;
    cam.left = cam.bottom = -radius; cam.right = cam.top = radius; cam.near = 0.01; cam.far = radius * 5;
    cam.updateProjectionMatrix();
    if (gltf.animations.length) {
      mixer = new THREE.AnimationMixer(model);
      // Prefer a looping "idle/dance/walk"-style clip when there are many (e.g. RobotExpressive).
      const clip = gltf.animations.find((c) => /dance|walk|idle/i.test(c.name)) ?? gltf.animations[0];
      mixer.clipAction(clip).play();
    }
    loaded = true;
  }, undefined, (e) => console.error("gltf load failed", e));

  const orbit = Number(params.get("orbit") ?? 1);
  let yaw = 0.6, pitch = 0.35, dist = 0;
  return {
    scene, camera,
    ready: () => loaded,
    update(dt, t, input, autopilot) {
      mixer?.update(dt);
      if (!loaded) return;
      dist ||= radius * 2.1 * orbit;
      if (autopilot && params.get("cam") !== "static") yaw = 0.6 + t * 0.35;
      yaw -= input.lookX * 0.03; pitch = Math.max(-0.2, Math.min(1.3, pitch + input.lookY * 0.02));
      input.lookX = input.lookY = 0;
      if (input.has("KeyW", "ArrowUp")) dist *= 1 - dt;
      if (input.has("KeyS", "ArrowDown")) dist *= 1 + dt;
      if (input.has("KeyA", "ArrowLeft")) yaw += dt;
      if (input.has("KeyD", "ArrowRight")) yaw -= dt;
      // Fit the depth range to the orbit. With Tokyo's radius of ~445, a
      // fixed near plane of 0.05 leaves about one world unit per depth step
      // at the centre, causing nearby surfaces to flicker as the camera turns.
      // Leave room for animated parts and for zooming inside the model.
      const extent = 1.3 * radius;
      const near = Math.max(radius * 0.0001, dist - extent);
      const far = dist + extent;
      if (near > 0 && far > near && (camera.near !== near || camera.far !== far)) {
        camera.near = near;
        camera.far = far;
        camera.updateProjectionMatrix();
      }
      camera.position.set(
        center.x + Math.sin(yaw) * Math.cos(pitch) * dist, center.y + Math.sin(pitch) * dist, center.z + Math.cos(yaw) * Math.cos(pitch) * dist);
      camera.lookAt(center);
    },
  };
});
