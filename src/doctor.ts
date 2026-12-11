// `doctor` swatch: shows a human what this terminal really renders, per glyph tier and per colour tier,
// using the same tier encoder as the live backends on a small CPU-rendered test image.
import { COLOR_TIERS, GLYPH_TIERS, describeCaps, type DisplayCaps } from "./caps";
import { CellEncoder, MONO_RAMP, tierPatterns } from "./backends/cells";
import { GLYPH_TABLE } from "./backends/glyph-table";
import { linToSrgb8, SRGB_TO_LIN } from "./palette";

// Per tier: what it adds over the tier below (each row should show clean shapes that touch the cell edges).
const g = (...i: number[]) => i.map((k) => GLYPH_TABLE[k]).join("");
const SAMPLE_GLYPHS: Record<string, string> = {
  octant: g(0x01, 0x06, 0x19, 0x2c, 0x37, 0x4b, 0x52, 0x63, 0x6d, 0x7e, 0x91, 0xa6) + " " + g(290, 291), // + ◢◣
  legacy13: g(268, 269, 274, 279, 284, 289) + " " + g(266, 267) + " " + g(292, 295, 298, 301) + " " + g(0x03, 0x14, 0x28, 0x3f),
  quadrant: tierPatterns("quadrant").map((p) => GLYPH_TABLE[p]).join("") + " " + g(256, 257, 258, 259, 260, 262, 264, 265),
  halfblock: tierPatterns("halfblock").map((p) => GLYPH_TABLE[p]).join("") + " " + g(304, 305),
  ascii: MONO_RAMP,
};

/** Test image: lit sphere over a hue gradient, sampled at 2x4 sub-cells per cell (linear RGB). */
function testImage(cols: number, rows: number) {
  const w = cols * 2, h = rows * 4, img = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = x / (w - 1), v = y / (h - 1);
    // background: horizontal hue sweep darkening downwards
    const hue = u * 6, f = hue - Math.floor(hue), k = Math.floor(hue) % 6;
    const rgb = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][k].map((c) => c * (1 - 0.8 * v) * 0.6);
    // sphere (cells are ~1:2, sub-cells ~1:1)
    const dx = (x - w * 0.5) / (h * 0.45), dy = (y - h * 0.5) / (h * 0.45);
    const r2 = dx * dx + dy * dy;
    if (r2 < 1) {
      const nz = Math.sqrt(1 - r2), lambert = Math.max(0, -0.5 * dx - 0.6 * dy + 0.62 * nz);
      const spec = Math.pow(Math.max(0, lambert), 24);
      rgb[0] = 0.9 * lambert + spec; rgb[1] = 0.85 * lambert + spec; rgb[2] = 0.75 * lambert + spec;
    }
    img.set(rgb, (y * w + x) * 3);
  }
  return { w, h, img };
}

/** Exact 2-colour least squares over a tier's patterns (linear RGB), like the GPU fit but on the CPU. */
function render(d: DisplayCaps, cols: number, rows: number, top: number): Uint8Array {
  const { w, img } = testImage(cols, rows);
  const encd = new CellEncoder(d, 0);
  encd.reset({ cols, rows, top, left: 2 });
  encd.begin();
  const pats = tierPatterns(d.color === "mono" ? "octant" : d.glyphs).filter((p) => p < 128);
  const px = new Float32Array(24);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    for (let i = 0; i < 8; i++) { const x = c * 2 + (i & 1), y = r * 4 + (i >> 1); px.set(img.subarray((y * w + x) * 3, (y * w + x) * 3 + 3), i * 3); }
    let best = 0, bestErr = Infinity, bOn = [0, 0, 0], bOff = [0, 0, 0];
    for (const p of pats) {
      const on = [0, 0, 0], off = [0, 0, 0];
      let n = 0;
      for (let i = 0; i < 8; i++) { const t = (p >> i) & 1 ? on : off; if ((p >> i) & 1) n++; for (let j = 0; j < 3; j++) t[j] += px[i * 3 + j]; }
      for (let j = 0; j < 3; j++) { on[j] /= n || 1; off[j] /= 8 - n || 1; }
      let err = 0;
      for (let i = 0; i < 8; i++) { const t = (p >> i) & 1 ? on : off; for (let j = 0; j < 3; j++) err += (px[i * 3 + j] - t[j]) ** 2; }
      if (err < bestErr - 1e-9) { bestErr = err; best = p; bOn = n ? on : off; bOff = off; }
    }
    const s = (v: number) => linToSrgb8(Math.min(1, Math.max(0, v)));
    encd.cell(r, c, best, s(bOn[0]), s(bOn[1]), s(bOn[2]), s(bOff[0]), s(bOff[1]), s(bOff[2]));
  }
  return encd.finish();
}

export function swatch(d: DisplayCaps, termRows: number): string {
  const mark = " <- detected"; // ASCII: ◀ is missing from VGA/CP437 console fonts
  const out: string[] = [];
  // Not in UTF-8 mode: multi-byte glyphs would arrive as 8-bit bytes, some of them C1 controls (0x9B = CSI on an
  // 8-bit VT220), so only 7-bit text is printed and the Unicode rows are skipped (force them with --glyphs).
  const sevenBit = d.glyphs === "ascii";
  const line = (s = "") => out.push((sevenBit ? s.replace(/→/g, "->").replace(/·/g, "/").replace(/[^\x00-\x7e]/g, "?") : s) + "\x1b[0m\r\n");
  line(`Detected: ${describeCaps(d)}  (glyphs ${d.glyphs}, colours ${d.color}; terminal ${d.terminal || "unknown"}${d.multiplexer ? `, inside ${d.multiplexer}` : ""}; ?2026 ${d.sync === null ? "not answered" : d.sync ? "yes" : "no"})`);
  for (const r of d.reasons) line(`  - ${r}`);
  line();
  line("Glyph tiers (clean shapes touching the cell edges, no boxes or question marks; ◢◣ ending the octant row");
  line("must fill the lower corners exactly, or stay on a lower tier):");
  for (const g of GLYPH_TIERS) {
    if (sevenBit && g !== "ascii") { line(`  ${g.padEnd(10)} (skipped: not a UTF-8 terminal)`); continue; }
    line(`  ${g.padEnd(10)} ${SAMPLE_GLYPHS[g]}${g === d.glyphs ? mark : ""}`);
  }
  line();
  line("Colour tiers (ramps should be smooth / distinct, never blank or blinking):");
  let tc = "";
  for (let i = 0; i < 48; i++) { const h = i / 48 * 6, f = h - Math.floor(h), k = Math.floor(h) % 6; const c = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][k].map((v) => Math.round(v * 255)); tc += `\x1b[48;2;${c.join(";")}m `; }
  line(`  ${"truecolor".padEnd(10)} ${tc}\x1b[0m${d.color === "truecolor" ? mark : ""}`);
  let c256 = "";
  for (let i = 0; i < 24; i++) c256 += `\x1b[48;5;${16 + 36 * 5 + Math.floor(i / 4)}m \x1b[48;5;${232 + i}m `;
  line(`  ${"256".padEnd(10)} ${c256}\x1b[0m${d.color === "256" ? mark : ""}`);
  let c16 = "";
  for (let i = 0; i < 8; i++) c16 += `\x1b[4${i}m   `;
  for (let i = 0; i < 8; i++) c16 += `\x1b[10${i}m   `;
  line(`  ${"16".padEnd(10)} ${c16}\x1b[0m${d.color === "16" ? mark : ""}`);
  let c8 = "";
  for (let i = 0; i < 8; i++) c8 += `\x1b[4${i}m      `;
  line(`  ${"8".padEnd(10)} ${c8}\x1b[0m${d.color === "8" ? mark : ""}`);
  line(`  ${"mono".padEnd(10)} ${MONO_RAMP.split("").map((ch) => ch + ch).join("")}${d.color === "mono" ? mark : ""}`);
  line();
  // Test picture at the detected tiers, then the same picture one tier down in each dimension for comparison.
  const pics: [string, DisplayCaps][] = [[`detected (${describeCaps(d)})`, d]];
  const gi = GLYPH_TIERS.indexOf(d.glyphs), ci = COLOR_TIERS.indexOf(d.color);
  if (gi < GLYPH_TIERS.length - 1) pics.push([`glyphs ${GLYPH_TIERS[gi + 1]}`, { ...d, glyphs: GLYPH_TIERS[gi + 1] }]);
  if (ci < COLOR_TIERS.length - 1) pics.push([`colours ${COLOR_TIERS[ci + 1]}`, { ...d, color: COLOR_TIERS[ci + 1] }]);
  const cols = 26, rows = 8;
  line("Test picture: detected tiers, then one tier lower in each dimension:");
  const labels = pics.map(([l]) => l.slice(0, cols).padEnd(cols + 2)).join("");
  line(`  ${labels}`);
  // Draw side by side with absolute cursor positioning relative to the current bottom line: reserve rows first.
  const body = out.join("");
  let pic = "";
  for (let i = 0; i < rows; i++) pic += "\r\n";
  pic += `\x1b[${rows}A\x1b7`; // up to the first picture row, save cursor
  pics.forEach(([, dc], k) => {
    const bytes = new TextDecoder().decode(render(dc, cols, rows, 0));
    // CellEncoder positions absolutely (CUP); rewrite rows relative to the saved cursor instead.
    // (DECSC/DECRC + CUD + CR + CUF only: VT100-safe, no CHA.)
    pic += "\x1b8" + bytes.replace(/\x1b\[(\d+);(\d+)H/g, (_m, r, c) => `\x1b8${+r > 1 ? `\x1b[${+r - 1}B` : ""}\r\x1b[${+c - 1 + k * (cols + 2)}C`) + "\x1b[0m";
  });
  pic += `\x1b8\x1b[${rows}B\r\n`;
  void termRows;
  return body + pic;
}
