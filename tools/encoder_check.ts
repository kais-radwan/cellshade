#!/usr/bin/env bun
// Correctness check for the octant truecolor encoder (src/backends/octant.ts): feeds synthetic cell frames through
// OctantBackend.render, replays the bytes in a minimal terminal model (CUP, CUF, SGR 38;2 / 48;2, UTF-8 glyphs) and
// checks that every octant sub-cell on screen is within the tolerance of the frame's colour (extra glyphs: same glyph,
// fg and bg within tolerance). Frames mix random cells, small drifts, flips of fg/bg and spatially smooth regions, so
// pen reuse, orientation flipping, skipping and cursor moves are all exercised.
//   bun tools/encoder_check.ts [--frames 200] [--tol 2] [--fast]
import { parseArgs } from "node:util";
import fs from "node:fs";
import { GLYPH_CHARS, OctantBackend } from "../src/backends/octant";
import { HalfBlockBackend } from "../src/backends/halfblock";
import { FORMAT_OCTANT_CELLS, FORMAT_RGBA8_BOTTOM_UP } from "../src/protocol";
import { PacketReplay } from "./packet-replay";
import { nativeEncoder, nativeStatus } from "../src/backends/native";
import { headlessCaps } from "../src/caps";
import { AnsiScreen } from "../src/fast/screen";
import { verifyCells, verifyHalves } from "./verify_cells";


const { values: a } = parseArgs({ options: { frames: { type: "string", default: "200" }, tol: { type: "string" }, "vary-tol": { type: "boolean", default: false },
  compare: { type: "string" }, fast: { type: "boolean" } } });
const FRAMES = +a.frames!, BASE_TOL = Number(a.tol ?? 0);
if (!Number.isInteger(BASE_TOL) || BASE_TOL < 0 || BASE_TOL > 255) throw new Error("invalid --tol");
let TOL = BASE_TOL; // --vary-tol: a new tolerance every frame (as rate control does), checked against that frame's

// --compare DIR: frames dumped with TT_DUMP=DIR (bench/demo) go through the native and the JS encoder side by side,
// at a varying tolerance or a fixed --tol. Check the complete transport round trip
// before feeding the reconstructed bytes to the native encoder.
if (a.compare) {
  if (!nativeEncoder()) { console.log(`native encoder ${nativeStatus}`); process.exit(1); }
  const dir = a.compare, grid = JSON.parse(fs.readFileSync(`${dir}/grid.json`, "utf8"));
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("frame_")).sort();
  if (!files.length) throw new Error(`no frames in ${dir}`);
  const terminal = new AnsiScreen(grid.cols + grid.left, grid.rows + grid.top);
  const ss = grid.format === FORMAT_RGBA8_BOTTOM_UP ? grid.width / grid.cols : 0;
  const transport = new PacketReplay();
  const backend = () => ss ? new HalfBlockBackend(ss) : new OctantBackend(1, 2);
  const nat = backend(), js = backend();
  const local = a.fast && !ss ? new OctantBackend() : null;
  const localScreen = local && new AnsiScreen(terminal.cols, terminal.rows);
  local?.setDisplay({ ...headlessCaps(), terminal: "fast" });
  await local?.reset(grid);
  const hash = new Bun.CryptoHasher("sha256");
  js.useNative = false;
  await nat.reset(grid); await js.reset(grid);
  let tn = 0, tj = 0, bytes = 0, localMs = 0, localBytes = 0;
  for (let f = 0; f < files.length; f++) {
    const px = fs.readFileSync(`${dir}/${files[f]}`);
    const decoded = grid.format === FORMAT_OCTANT_CELLS ? transport.frame(px, grid) : px;
    const tol = a.tol === undefined ? [2, 2, 6, 16, 4, 0][Math.floor(f / 7) % 6] : BASE_TOL;
    nat.setTolerance(tol); js.setTolerance(tol);
    let t = performance.now();
    const a1 = (await nat.render(decoded, grid.width, grid.height)).ansi;
    tn += performance.now() - t; t = performance.now();
    const a2 = (await js.render(px, grid.width, grid.height)).ansi;
    tj += performance.now() - t;
    bytes += a1.length;
    if (Buffer.compare(a1, a2)) throw new Error(`frame ${f} (tol ${tol}) differs: ${a1.length} vs ${a2.length} bytes`);
    hash.update(a1);
    terminal.write(a1);
    try {
      if (ss) verifyHalves(px, terminal, grid, ss, tol);
      else verifyCells(px, terminal, grid, tol);
      if (local && localScreen) {
        local.setTolerance(tol);
        const start = performance.now();
        const { ansi } = await local.render(px, grid.width, grid.height);
        localMs += performance.now() - start;
        if (Buffer.compare(ansi, a1)) throw new Error("fast and regular ANSI streams differ");
        localBytes += ansi.length;
        localScreen.write(ansi);
        verifyCells(px, localScreen, grid, tol);
      }
    }
    catch (e) { throw new Error(`frame ${f}: ${e}`); }
  }
  console.log(`ok: ${files.length} frames ${grid.cols}x${grid.rows} identical, decoded cells verified (tol ${a.tol ?? "varying"}), ${(bytes / files.length / 1024).toFixed(0)} KB/frame; ` +
    `native ${(tn / files.length).toFixed(2)} ms/frame, JS ${(tj / files.length).toFixed(2)} ms/frame`);
  console.log("ANSI bodies SHA-256", hash.digest("hex"));
  const { fullBytes, wireBytes, residualFrames } = transport;
  if (fullBytes) console.log(`Transport verified, ${residualFrames} residual frames, ${Math.round(wireBytes / files.length)} bytes/frame, ${(100 * (1 - wireBytes / fullBytes)).toFixed(2)}% below full frames`);
  if (local) console.log(`Fast ANSI verified for ${files.length} frames, ${(localBytes / files.length / 1024).toFixed(0)} KB/frame, ${(localMs / files.length).toFixed(2)} ms/frame to encode`);
  process.exit(0);
}
const cols = 61, rows = 23, top = 2, left = 3; // odd sizes and an offset grid
const NX = GLYPH_CHARS.length - 256;
const charIndex = new Map(GLYPH_CHARS.map((c, i) => [c, i]));

let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
const ri = (n: number) => Math.floor(rnd() * n);
const clamp = (v: number) => Math.max(0, Math.min(255, v));

type Cell = { p: number; F: number[]; B: number[] };
const randCol = (base?: number[]) => (base ? base.map((v) => clamp(v + ri(2 * TOL + 3) - TOL - 1)) : [ri(256), ri(256), ri(256)]);
let cells: Cell[] = Array.from({ length: rows * cols }, () => ({ p: ri(128), F: randCol(), B: randCol() }));

function frameBytes(cs: Cell[]): Uint8Array {
  // (2*cols) x rows RGBA8, rows bottom-up: even pixel = fg + glyph low byte, odd = bg + glyph high byte
  const px = new Uint8Array(cols * 2 * rows * 4);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const { p, F, B } = cs[r * cols + c];
    const o = ((rows - 1 - r) * cols * 2 + c * 2) * 4;
    px.set([F[0], F[1], F[2], p & 255, B[0], B[1], B[2], p >> 8], o);
  }
  return px;
}

// terminal model
type Shown = { ch: string; fg: number[] | null; bg: number[] | null };
const screen: Shown[][] = Array.from({ length: top + rows + 2 }, () => Array.from({ length: left + cols + 2 }, () => ({ ch: " ", fg: null, bg: null })));
function play(bytes: Uint8Array) {
  const s = new TextDecoder().decode(bytes);
  let r = 0, c = 0, fg: number[] | null = null, bg: number[] | null = null;
  for (let i = 0; i < s.length;) {
    if (s[i] === "\x1b") {
      if (s[i + 1] !== "[") throw new Error(`unexpected escape at ${i}: ${JSON.stringify(s.slice(i, i + 12))}`);
      let j = i + 2;
      while (j < s.length && /[0-9;]/.test(s[j])) j++;
      const params = s.slice(i + 2, j), fin = s[j];
      if (fin === "H") { const [y, x] = params.split(";").map(Number); r = y - 1; c = x - 1; }
      else if (fin === "C") c += params === "" ? 1 : +params;
      else if (fin === "m") {
        const v = params.split(";").map(Number);
        for (let k = 0; k < v.length;) {
          if ((v[k] === 38 || v[k] === 48) && v[k + 1] === 2) { const col = v.slice(k + 2, k + 5); if (v[k] === 38) fg = col; else bg = col; k += 5; }
          else throw new Error(`unexpected SGR ${params}`);
        }
      } else throw new Error(`unexpected CSI final ${fin} (${params})`);
      i = j + 1;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    screen[r][c] = { ch, fg, bg };
    c++;
    i += ch.length;
  }
}

function subcellColours(ch: string, fg: number[] | null, bg: number[] | null): (number[] | null)[] | null {
  const idx = charIndex.get(ch);
  if (idx === undefined || idx >= 256) return null;
  return Array.from({ length: 8 }, (_, b) => ((idx >> b) & 1 ? fg : bg));
}
const within = (x: number[] | null, y: number[]) => !!x && x.every((v, k) => Math.abs(v - y[k]) <= TOL);

const enc = new OctantBackend(1, TOL);
if (a.fast) enc.setDisplay({ ...headlessCaps(), terminal: "fast" });
await enc.reset({ cols, rows, top, left });
let bytes = 0, fails = 0;
for (let f = 0; f < FRAMES; f++) {
  if (a["vary-tol"]) { TOL = [0, 2, 5, 12, 24][ri(5)]; enc.setTolerance(TOL); }
  if (f > 0) {
    cells = cells.map((cell, i) => {
      const k = rnd();
      if (k < 0.5) return cell;                                                        // unchanged
      if (k < 0.7) return { p: cell.p, F: randCol(cell.F), B: randCol(cell.B) };      // drift within ~tol
      if (k < 0.75 && cell.p < 256) return { p: cell.p ^ 255, F: cell.B, B: cell.F }; // same look, other orientation
      if (k < 0.8 && NX > 0) return { p: 256 + ri(NX), F: randCol(), B: randCol() }; // extra glyph
      if (k < 0.9) {                                                                  // smooth: copy a neighbour's colours
        const n = cells[Math.max(0, i - 1)];
        return { p: ri(128), F: randCol(n.F), B: randCol(n.B) };
      }
      return { p: k < 0.93 ? 0 : ri(128), F: randCol(), B: randCol() };              // new random (some spaces)
    });
  }
  const out = await enc.render(frameBytes(cells), cols * 2, rows);
  bytes += out.ansi.length;
  play(out.ansi);
  for (let r = 0; r < rows && fails < 10; r++) for (let c = 0; c < cols && fails < 10; c++) {
    const want = cells[r * cols + c], got = screen[top + r][left + c];
    let ok: boolean;
    if (want.p >= 256) ok = got.ch === GLYPH_CHARS[want.p] && within(got.fg, want.F) && within(got.bg, want.B);
    else {
      const shown = subcellColours(got.ch, got.fg, got.bg);
      ok = !!shown && Array.from({ length: 8 }, (_, b) => ((want.p >> b) & 1 ? want.F : want.B)).every((w, b) => within(shown[b], w));
    }
    if (!ok) { fails++; console.error(`frame ${f} cell ${r},${c}: want ${JSON.stringify(want)} got ${JSON.stringify(got)}`); }
  }
  if (fails) break;
}
console.log(fails ? `FAIL` : `ok: ${FRAMES} frames ${cols}x${rows}, tol ${a["vary-tol"] ? "varying" : TOL}, ${(bytes / FRAMES / 1024).toFixed(1)} KB/frame`);
process.exit(fails ? 1 : 0);
