import { expect, test } from "bun:test";
import { HalfBlockBackend } from "../src/backends/halfblock";
import { nativeEncoder, nativeStatus } from "../src/backends/native";
import { GLYPH_CHARS, OctantBackend } from "../src/backends/octant";
import { headlessCaps } from "../src/caps";
import { AnsiScreen, CHARS } from "../src/fast/screen";
import { verifyCells, verifyHalves } from "./verify_cells";

const text = (s: string) => new TextEncoder().encode(s);
const grid = { cols: 37, rows: 9, top: 2, left: 3 }; // all glyphs + partial SIMD batch

function example() {
  const px = new Uint8Array(grid.cols * grid.rows * 8 + 1).subarray(1); // unaligned
  for (let i = 0; i < px.length / 8; i++) {
    const p = i % GLYPH_CHARS.length;
    px.set([i, i * 23, 255 - i, p, 255 - i, i * 3, i * 17, p >> 8], 8 * i);
  }
  return px;
}

test("native and reference encoders agree on every glyph, sparse updates and tolerance changes", async () => {
  const nat = new OctantBackend(), js = new OctantBackend();
  if (process.env.TT_NATIVE !== "0") expect(nativeEncoder(), nativeStatus).not.toBeNull();
  js.useNative = false;
  const screen = new AnsiScreen(grid.cols + grid.left, grid.rows + grid.top);
  await nat.reset(grid);
  await js.reset(grid);
  const px = example();
  async function run(tol: number) {
    nat.setTolerance(tol);
    js.setTolerance(tol);
    const { ansi } = await nat.render(px, grid.cols * 2, grid.rows);
    const ref = await js.render(px, grid.cols * 2, grid.rows);
    expect(Buffer.compare(ansi, ref.ansi)).toBe(0);
    screen.write(text("\x1b[?2026h"));
    screen.write(ansi);
    screen.write(text("\x1b[0m\x1b[?2026l"));
    verifyCells(px, screen, grid, tol);
    return ansi.length;
  }
  expect(await run(0)).toBeGreaterThan(0);
  expect(await run(0)).toBe(0);
  px[0] ^= 255; // space foreground is invisible
  expect(await run(0)).toBe(0);
  px[8] += 1;
  expect(await run(2)).toBe(0);
  expect(await run(0)).toBeGreaterThan(0);
  for (const tol of [24, 2, 255, 128, 4, 0]) {
    for (let i = 0; i < px.length; i += 24) {
      px[i + 1] ^= 127;
      px[i + 5] ^= 255;
    }
    await run(tol);
  }
});

test("both encoders reject invalid inputs without changing their screen record", async () => {
  for (const useNative of [true, false]) {
    const encoder = new OctantBackend();
    encoder.useNative = useNative;
    await encoder.reset(grid);
    const px = example();
    const render = (data: Uint8Array) => encoder.render(data, grid.cols * 2, grid.rows);
    await render(px);
    await expect(encoder.reset({ ...grid, cols: -2, rows: -1 })).rejects.toThrow("grid");
    await expect(encoder.reset({ ...grid, left: 65535 })).rejects.toThrow("grid");
    await expect(render(px.subarray(8))).rejects.toThrow("length");
    for (const k of [7, px.length - 1]) {
      const bad = px.slice();
      bad[4] ^= 255;
      bad[k] = 255;
      await expect(render(bad)).rejects.toThrow("glyph index");
      expect((await render(px)).ansi.length).toBe(0);
    }
  }
});

test("fast terminal decodes truecolour, palette, reverse, cursor moves, repeat and clear", () => {
  const s = new AnsiScreen(12, 2);
  s.write(text("\x1b[2;2H\x1b[38;2;1;10;255;48;2;254;0;19m▀\x1b[2C\x1b[7m▄\x1b[2b"));
  const index = (x: number) => (12 + x) * 2;
  expect(s.cells[index(1)]).toBe(0x0f010aff);
  expect(s.cells[index(1) + 1]).toBe(0xfe0013);
  expect(s.cells[index(2)]).toBe(0);
  for (const x of [4, 5, 6]) {
    expect(s.cells[index(x)]).toBe(0xf0fe0013);
    expect(s.cells[index(x) + 1]).toBe(0x010aff);
  }
  s.write(text("\x1b[0m\x1b[H\x1b[38;5;196;48;5;21mA│·→≤"));
  expect(s.cells[0] & 0xffffff).toBe(0xff0000);
  expect(s.cells[1] & 0xffffff).toBe(255);
  for (const [i, ch] of [..."A│·→≤"].entries()) {
    const code = (s.cells[i * 2] >>> 24) | ((s.cells[i * 2 + 1] >>> 24) << 8);
    expect(CHARS[code]).toBe(ch);
  }
  s.write(text("\x1b[0m\x1b[2J"));
  expect(s.cells.every((word) => word === 0)).toBe(true);
});

test("the fast terminal accepts only supported UTF-8 and complete ANSI sequences", () => {
  expect(() => new AnsiScreen(-1, 4)).toThrow();
  const s = new AnsiScreen(2, 2);
  for (const bytes of [
    text("\x1b_Ga=T"), text("\x1bPq"), text("\x1b]1337;File="), text("\x1b[38;2;1;2"),
    text("\x1b[38;2;256;3;2m"), text("\x1b[65536C"), text("\x1b[3b"), text("🐱"),
    Uint8Array.of(0xf0, 0x9c), Uint8Array.of(0xc0, 0xa0), Uint8Array.of(0xf0, 0x80, 0x80, 0xa0),
  ]) expect(() => s.write(bytes)).toThrow();
});

test("half-block and indexed colour paths address wide grids and sparse changes past column 999", async () => {
  const wide = { cols: 1219, rows: 1, left: 0, top: 0 };
  for (const color of ["truecolor", "256", "16", "8", "mono"]) {
    const b = new HalfBlockBackend(1, 0);
    b.setDisplay(headlessCaps({ colors: color }));
    await b.reset(wide);
    const s = new AnsiScreen(wide.cols, wide.rows);
    const px = new Uint8Array(8 * wide.cols);
    const draw = async () => s.write((await b.render(px, wide.cols, 2)).ansi);
    await draw();
    const last = 2 * (wide.cols - 1);
    // Only the background of a blank cell is visible. The pen can change
    // while drawing other cells on the same row.
    const visible = () => [s.cells[last] >>> 24, s.cells[last + 1]];
    const before = visible();
    px.fill(255, px.length - 4);
    await draw();
    expect(visible()).not.toEqual(before);
    px.fill(255, 4 * wide.cols, 4 * wide.cols + 4);
    px.fill(0, px.length - 4);
    await draw();
    expect(visible()).toEqual(before);
  }
});

test("half-block native and JS encoders emit identical bytes across supersampling, redraws and tolerances", async () => {
  const g = { cols: 41, rows: 7, top: 12344, left: 65300 };
  let seed = 42;
  const noise = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
  for (const ss of [1, 2, 3, 6, 8]) {
    const nat = new HalfBlockBackend(ss), js = new HalfBlockBackend(ss);
    js.useNative = false;
    const screen = new AnsiScreen(g.cols, g.rows);
    const decoded = new HalfBlockBackend(ss);
    const origin = { ...g, top: 0, left: 0 };
    await decoded.reset(origin);
    const w = g.cols * ss, h = g.rows * ss * 2;
    const px = new Uint8Array(4 * w * h + 1).subarray(1);
    for (const b of [nat, js]) await b.reset(g);
    const check = async (tol: number) => {
      for (const b of [nat, js]) b.setTolerance(tol);
      const a = (await nat.render(px, w, h)).ansi, b = (await js.render(px, w, h)).ansi;
      expect(Buffer.compare(a, b)).toBe(0);
      decoded.setTolerance(tol);
      screen.write((await decoded.render(px, w, h)).ansi);
      verifyHalves(px, screen, origin, ss, tol);
      return a.length;
    };
    expect(await check(0)).toBeGreaterThan(0);
    expect(await check(0)).toBe(0);
    for (const tol of [0, 1, 8, 255, 0, 2, 0]) {
      for (let i = 0; i < px.length; i++) if (noise() < 60) px[i] = noise();
      await check(tol);
      expect(await check(tol)).toBe(0);
    }
    px.fill(255);
    await check(0);
    await expect(nat.render(px.subarray(1), w, h)).rejects.toThrow("grid");
    await expect(nat.render(px, h, w)).rejects.toThrow("grid");
    await expect(nat.reset({ ...g, left: 65535 })).rejects.toThrow("grid");
    await expect(nat.reset({ ...g, rows: 0 })).rejects.toThrow("grid");
  }
});
