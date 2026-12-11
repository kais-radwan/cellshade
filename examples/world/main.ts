// "Courtyard at dusk": an original walkable scene for interactive terminal validation. Textured geometry,
// shadows, fog, animated emissive objects, particles and simple collision.
import * as THREE from "three";
import { canvasTexture, params, rng, runApp, type InputState } from "../shared/app";

type Box = { minX: number; maxX: number; minZ: number; maxZ: number };
type Circle = { x: number; z: number; r: number };

runApp((renderer) => {
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x2a2f48, 22, 75);
  const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 400);
  const rand = rng(7);
  const boxes: Box[] = [];
  const circles: Circle[] = [];

  // Sky dome: warm horizon to deep blue zenith.
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(300, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {},
    vertexShader: `varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: `varying vec3 vP; void main(){
      float h = clamp(vP.y, -0.2, 1.0);
      vec3 horizon = vec3(1.0, 0.55, 0.32), mid = vec3(0.42, 0.33, 0.55), zenith = vec3(0.07, 0.10, 0.26);
      vec3 c = h < 0.18 ? mix(horizon, mid, smoothstep(0.0, 0.18, h)) : mix(mid, zenith, smoothstep(0.18, 0.8, h));
      float sun = pow(max(dot(vP, normalize(vec3(-0.6, 0.18, -0.78))), 0.0), 220.0);
      gl_FragColor = vec4(c + vec3(1.0, 0.8, 0.55) * sun * 2.0, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
  })));

  const sun = new THREE.DirectionalLight(0xffc08a, 2.6);
  sun.position.set(-24, 14, -30);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -34, right: 34, top: 34, bottom: -34, near: 1, far: 90 });
  sun.shadow.bias = -0.0008;
  scene.add(sun, new THREE.HemisphereLight(0x8ea4e0, 0x3a2a1c, 0.9));

  // Ground: stone tiles.
  const tiles = canvasTexture(512, (g, s) => {
    g.fillStyle = "#4a443e"; g.fillRect(0, 0, s, s);
    const n = 8, t = s / n;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const v = 120 + Math.floor(rand() * 40);
      g.fillStyle = `rgb(${v},${v - 8},${v - 18})`;
      g.fillRect(x * t + 3, y * t + 3, t - 6, t - 6);
    }
  }, 14);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(90, 90), new THREE.MeshStandardMaterial({ map: tiles, roughness: 0.92 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // Perimeter and inner walls: brick.
  const brick = canvasTexture(256, (g, s) => {
    g.fillStyle = "#6b3a2c"; g.fillRect(0, 0, s, s);
    const bh = s / 8, bw = s / 4;
    for (let r = 0; r < 8; r++) for (let c = -1; c < 5; c++) {
      const v = rand() * 30;
      g.fillStyle = `rgb(${150 + v},${78 + v / 2},${58 + v / 3})`;
      g.fillRect(c * bw + (r % 2) * bw / 2 + 2, r * bh + 2, bw - 4, bh - 4);
    }
  });
  const wallMat = new THREE.MeshStandardMaterial({ map: brick, roughness: 0.85 });
  const wall = (x: number, z: number, w: number, d: number, h = 4.5) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    const m = wallMat.clone(); m.map = brick.clone(); m.map.repeat.set(Math.max(w, d) / 3, h / 3); m.map.needsUpdate = true;
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, h / 2, z); mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    boxes.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });
  };
  wall(0, -30, 60, 1); wall(0, 30, 60, 1); wall(-30, 0, 1, 60); wall(30, 0, 1, 60);
  wall(-16, -12, 10, 1, 3); wall(16, 12, 10, 1, 3); wall(-11, 18, 1, 8, 3); wall(11, -18, 1, 8, 3);

  // Colonnade with lanterns.
  const stone = new THREE.MeshStandardMaterial({ color: 0xc9bca8, roughness: 0.7 });
  const lanternMat = new THREE.MeshStandardMaterial({ color: 0xffd38a, emissive: 0xffa040, emissiveIntensity: 3 });
  for (let i = 0; i < 8; i++) {
    for (const side of [-1, 1]) {
      const x = side * 22, z = -21 + i * 6;
      const p = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.55, 4.2, 16), stone);
      p.position.set(x, 2.1, z); p.castShadow = p.receiveShadow = true; scene.add(p);
      circles.push({ x, z, r: 0.55 });
      if (i % 2 === 0) {
        const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.32, 16, 8), lanternMat);
        lamp.position.set(x, 4.5, z); scene.add(lamp);
      }
    }
  }
  for (const [x, z, c] of [[-22, -9, 0xffa050], [22, 3, 0xffa050], [0, 0, 0x50e0ff]] as const) {
    const l = new THREE.PointLight(c, 30, 16, 1.6); l.position.set(x, 4, z); scene.add(l);
  }

  // Fountain with a turning sculpture.
  const basin = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.4, 0.8, 48, 1, true), stone);
  basin.position.y = 0.4; basin.castShadow = basin.receiveShadow = true; scene.add(basin);
  const rim = new THREE.Mesh(new THREE.TorusGeometry(3.2, 0.18, 8, 48), stone);
  rim.rotation.x = Math.PI / 2; rim.position.y = 0.8; scene.add(rim);
  const water = new THREE.Mesh(new THREE.CircleGeometry(3.1, 48), new THREE.MeshStandardMaterial({ color: 0x1f6f9a, roughness: 0.08, metalness: 0.4 }));
  water.rotation.x = -Math.PI / 2; water.position.y = 0.6; scene.add(water);
  const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1.1, 0.32, 160, 20),
    new THREE.MeshStandardMaterial({ color: 0x40d0e0, emissive: 0x0a6a80, emissiveIntensity: 1.2, metalness: 0.6, roughness: 0.25 }));
  knot.position.y = 2.8; knot.castShadow = true; scene.add(knot);
  circles.push({ x: 0, z: 0, r: 3.5 });

  // Trees.
  const bark = new THREE.MeshStandardMaterial({ color: 0x5a3d26, roughness: 1 });
  for (let i = 0; i < 14; i++) {
    const a = rand() * Math.PI * 2, d = 8 + rand() * 12;
    const x = Math.cos(a) * d, z = Math.sin(a) * d;
    if (Math.abs(x) > 19 || Math.abs(z) > 26) continue;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.28, 2.2, 8), bark);
    trunk.position.set(x, 1.1, z); trunk.castShadow = true; scene.add(trunk);
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.3 + rand() * 0.6, 0),
      new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(0.27 + rand() * 0.08, 0.5, 0.28 + rand() * 0.1), flatShading: true, roughness: 0.9 }));
    crown.position.set(x, 3 + rand() * 0.5, z); crown.castShadow = true; scene.add(crown);
    circles.push({ x, z, r: 0.45 });
  }

  // Crates.
  const wood = canvasTexture(128, (g, s) => {
    g.fillStyle = "#8a5a2b"; g.fillRect(0, 0, s, s);
    g.strokeStyle = "#5a3818"; g.lineWidth = 10; g.strokeRect(5, 5, s - 10, s - 10);
    g.beginPath(); g.moveTo(5, 5); g.lineTo(s - 5, s - 5); g.stroke();
  });
  const crateMat = new THREE.MeshStandardMaterial({ map: wood, roughness: 0.8 });
  for (const [x, z, s] of [[-25, 24, 1.6], [-23, 25, 1.2], [-25, 21.8, 1], [25, -24, 1.6], [6, 22, 1.4], [-7, -22, 1.4]]) {
    const c = new THREE.Mesh(new THREE.BoxGeometry(s, s, s), crateMat);
    c.position.set(x, s / 2, z); c.rotation.y = rand(); c.castShadow = c.receiveShadow = true; scene.add(c);
    boxes.push({ minX: x - s * 0.7, maxX: x + s * 0.7, minZ: z - s * 0.7, maxZ: z + s * 0.7 });
  }

  // Orbiting orbs.
  const orbs = [0xff5a5a, 0x5aff8a, 0x5a8aff, 0xffd25a, 0xd25aff].map((c, i) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.35, 20, 12), new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 2.5 }));
    m.castShadow = true; scene.add(m);
    return { m, r: 5 + i * 1.3, h: 1.4 + (i % 3) * 0.9, w: 0.4 + i * 0.13, p: i * 1.3 };
  });

  // Fireflies.
  const N = 260;
  const fpos = new Float32Array(N * 3), fseed = new Float32Array(N);
  for (let i = 0; i < N; i++) { fpos.set([(rand() - 0.5) * 56, 0.5 + rand() * 4, (rand() - 0.5) * 56], i * 3); fseed[i] = rand() * 100; }
  const fgeo = new THREE.BufferGeometry();
  fgeo.setAttribute("position", new THREE.BufferAttribute(fpos, 3));
  const flies = new THREE.Points(fgeo, new THREE.PointsMaterial({ color: 0xfff0a0, size: 0.16, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
  scene.add(flies);

  // Player.
  const player = { x: 0, z: 19, yaw: 0, pitch: -0.08 };
  const R = 0.35;
  const blocked = (x: number, z: number) =>
    boxes.some((b) => x > b.minX - R && x < b.maxX + R && z > b.minZ - R && z < b.maxZ + R) ||
    circles.some((c) => (x - c.x) ** 2 + (z - c.z) ** 2 < (c.r + R) ** 2);

  const path = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 1.7, 19), new THREE.Vector3(14, 2.2, 14), new THREE.Vector3(18, 1.7, -2), new THREE.Vector3(10, 2.6, -17),
    new THREE.Vector3(-6, 1.7, -14), new THREE.Vector3(-18, 2.0, -4), new THREE.Vector3(-15, 1.7, 12),
  ], true);
  const look = new THREE.Vector3();

  return {
    scene, camera,
    update(dt: number, t: number, input: InputState, autopilot: boolean) {
      knot.rotation.set(t * 0.4, t * 0.7, 0);
      for (const o of orbs) o.m.position.set(Math.cos(t * o.w + o.p) * o.r, o.h + Math.sin(t * 1.7 + o.p) * 0.4, Math.sin(t * o.w + o.p) * o.r);
      for (let i = 0; i < N; i++) {
        const s = fseed[i];
        fpos[i * 3] += Math.sin(t * 0.7 + s) * dt * 0.4;
        fpos[i * 3 + 1] += Math.cos(t * 0.9 + s * 1.3) * dt * 0.25;
        fpos[i * 3 + 2] += Math.cos(t * 0.6 + s * 0.7) * dt * 0.4;
      }
      fgeo.attributes.position.needsUpdate = true;

      if (autopilot) {
        // Benchmark cameras: "yaw" turns in place at arrow-key speed (mouse look), "walk" walks straight ahead.
        const cam = params.get("cam");
        if (cam === "yaw" || cam === "walk") {
          camera.position.set(0, 1.7, cam === "walk" ? 24 - 3.6 * (t % 10) : 19);
          camera.rotation.set(-0.08, cam === "yaw" ? 1.9 * t : 0, 0, "YXZ");
          return;
        }
        const u = cam === "static" ? 0.06 : (t * 0.022) % 1;
        camera.position.copy(path.getPointAt(u));
        look.copy(path.getPointAt((u + 0.03) % 1)).lerp(new THREE.Vector3(0, 2, 0), 0.35);
        camera.lookAt(look);
        return;
      }
      const turn = 1.9 * dt;
      if (input.has("ArrowLeft")) player.yaw += turn;
      if (input.has("ArrowRight")) player.yaw -= turn;
      if (input.has("ArrowUp")) player.pitch += turn * 0.6;
      if (input.has("ArrowDown")) player.pitch -= turn * 0.6;
      player.yaw -= input.lookX * 0.035; player.pitch -= input.lookY * 0.035;
      input.lookX = input.lookY = 0;
      player.pitch = Math.max(-1.2, Math.min(1.2, player.pitch));
      const fwd = (input.has("KeyW") ? 1 : 0) - (input.has("KeyS") ? 1 : 0);
      const str = (input.has("KeyD") ? 1 : 0) - (input.has("KeyA") ? 1 : 0);
      const speed = (input.has("ShiftLeft", "ShiftRight") ? 7 : 3.6) * dt;
      const sx = -Math.sin(player.yaw), sz = -Math.cos(player.yaw);
      const dx = (sx * fwd - sz * str) * speed, dz = (sz * fwd + sx * str) * speed;
      if (!blocked(player.x + dx, player.z)) player.x += dx; // axis-separated moves slide along walls
      if (!blocked(player.x, player.z + dz)) player.z += dz;
      camera.position.set(player.x, 1.7, player.z);
      camera.rotation.set(player.pitch, player.yaw, 0, "YXZ");
    },
  };
});
