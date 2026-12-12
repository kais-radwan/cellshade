// Calibration card: colour ramps, primaries, checkerboards, thin lines and aspect/orientation markers.
// Rendered with NoToneMapping so sRGB values round-trip; a circle must look round and "TOP-LEFT" must be top-left.
import * as THREE from "three";
import { params, runApp } from "../shared/app";

runApp((renderer) => {
  renderer.toneMapping = THREE.NoToneMapping;
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(0, 1, 1, 0, -1, 1);
  const canvas = document.createElement("canvas");
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex }));
  quad.position.set(0.5, 0.5, 0);
  scene.add(quad);
  let phase = 0;

  const draw = (w: number, h: number) => {
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#000"; g.fillRect(0, 0, w, h);
    const band = h / 6;
    for (let x = 0; x < w; x++) { g.fillStyle = `hsl(${(x / w) * 360},100%,50%)`; g.fillRect(x, 0, 1, band); }
    for (let x = 0; x < w; x++) { const v = Math.round((x / (w - 1)) * 255); g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x, band, 1, band); }
    const sw = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#00ffff", "#ff00ff", "#ffffff", "#808080"];
    sw.forEach((c, i) => { g.fillStyle = c; g.fillRect((i * w) / sw.length, band * 2, w / sw.length, band); });
    for (const [i, cell] of [1, 2, 4, 8].entries()) {
      const x0 = (i * w) / 8, y0 = band * 3;
      for (let y = 0; y < band; y += cell) for (let x = 0; x < w / 8; x += cell) {
        g.fillStyle = ((x / cell + y / cell) & 1) ? "#fff" : "#000"; g.fillRect(x0 + x, y0 + y, cell, cell);
      }
    }
    g.strokeStyle = "#fff"; g.lineWidth = 1;
    for (let i = 0; i < 12; i++) { g.beginPath(); g.moveTo(w / 2, band * 3 + band / 2); g.lineTo(w / 2 + Math.cos(i / 12 * Math.PI) * w / 5, band * 3 + band / 2 - Math.sin(i / 12 * Math.PI) * band / 2); g.stroke(); }
    const r = band * 0.9;
    g.lineWidth = Math.max(2, h / 90); g.strokeStyle = "#0f0";
    g.beginPath(); g.arc(w * 0.82, band * 4.5 + band / 2, r, 0, Math.PI * 2); g.stroke();
    g.fillStyle = "#ff0"; g.font = `bold ${Math.round(band * 0.5)}px sans-serif`; g.textBaseline = "top";
    g.fillText("TOP-LEFT", 4, 4);
    g.fillStyle = "#fff"; g.fillText("Cellshade calibration", 8, band * 4.4);
    tex.needsUpdate = true;
  };

  let size = [0, 0];
  const marker = new THREE.Mesh(new THREE.PlaneGeometry(0.04, 0.06), new THREE.MeshBasicMaterial({ color: 0xff3030 }));
  scene.add(marker);
  // Two distant moving patches with a mostly unchanged area between them.
  const second = params.get("markers") === "2" ? marker.clone() : null;
  if (second) scene.add(second);

  return {
    scene, camera,
    resize(w, h) { size = [w, h]; draw(w, h); },
    update(dt) {
      phase += dt * 0.25;
      marker.position.set(0.05 + (phase % 0.9), 0.08, 0.1); // a moving block to check temporal behaviour
      second?.position.set(1 - marker.position.x, 0.82, 0.1);
      if (!size[0]) return;
    },
  };
});
