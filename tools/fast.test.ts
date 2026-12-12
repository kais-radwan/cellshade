import { expect, test } from "bun:test";
import { HalfBlockBackend } from "../src/backends/halfblock";
import { nativeEncoder, nativeStatus } from "../src/backends/native";
import { GLYPH_CHARS, OctantBackend } from "../src/backends/octant";
import { headlessCaps } from "../src/caps";
import { AnsiScreen, CHARS } from "../src/fast/screen";
import { verifyCells, verifyHalves } from "./verify_cells";

const text = (s: string) => new TextEncoder().encode(s);
const grid = { cols: 37, rows: 9, top: 2, left: 3 }; // all glyphs + partial SIMD batch

test("the fast shader's octant bits match the reference atlas at sizes 1 and 2", async () => {
  const data = await Bun.file(import.meta.dir + "/glyphs/masks-8x16.npy").arrayBuffer();
  const masks = new Float32Array(data, 10 + new DataView(data).getUint16(8, true));
  // Fractional sizes use the font atlas. Complementing the glyph and
  // exchanging pens must preserve every sample there as well.
  for (let i = 0; i < 256 * 128; i++)
    if (masks[i] + masks[i ^ (255 << 7)] !== 1) throw Error("non-complementary octant masks");
  for (const scale of [1, 2]) {
    for (let code = 0; code < 256; code++) {
      for (let y = 0; y < 4 * scale; y++) for (let x = 0; x < 2 * scale; x++) {
        const u = Math.floor((x + 0.5) * 4 / scale), v = Math.floor((y + 0.5) * 4 / scale);
        const bit = Math.floor(y / scale) * 2 + Math.floor(x / scale);
        if (((code >> bit) & 1) !== masks[code * 128 + v * 8 + u])
          throw new Error(`mask mismatch at ${x},${y} for glyph ${code}, size ${scale}`);
      }
    }
  }
});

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

test("local SGR keeps every visible octant color through sparse changes, resets and tolerance switches", async () => {
  const b = new OctantBackend();
  b.setDisplay({ ...headlessCaps(), terminal: "fast" });
  const s = new AnsiScreen(grid.cols + grid.left, grid.rows + grid.top);
  const px = example();
  await b.reset(grid);
  async function draw(tol = 0) {
    b.setTolerance(tol);
    const { ansi } = await b.render(px, grid.cols * 2, grid.rows);
    s.write(ansi);
    s.write(text("\x1b[0m"));
    verifyCells(px, s, grid, tol);
    return new TextDecoder("utf-8", { fatal: true }).decode(ansi);
  }
  const first = await draw();
  expect(first).toContain("\x1b[38;2;1;23;254;48;2;254;3;17m" + GLYPH_CHARS[1]);
  expect(first).toContain("\x1b[48;2;255;0;0m ");
  px[0] ^= 7; // hidden foreground of a space
  expect(await draw()).toBe("");
  for (const i of [0, 1, 3, 9, grid.cols - 1, grid.cols, grid.cols * grid.rows - 1]) px[8*i+4] ^= 99;
  expect((await draw()).length).toBeGreaterThan(0);
  expect(await draw()).toBe("");
  px[9] += 1;
  expect(await draw(1)).toBe("");
  expect((await draw()).length).toBeGreaterThan(0);
  await b.reset(grid);
  expect((await draw()).length).toBeGreaterThan(0);
});

test("shorter octant complements reuse both pens and prefer a saved SGR over a shorter glyph", async () => {
  const g = { cols: 7, rows: 1, left: 0, top: 0 };
  const px = Uint8Array.of(
    1,2,3,3, 4,5,6,0,   1,2,3,63, 4,5,6,0,    1,2,3,15, 4,5,6,0,
    0,0,0,0, 1,2,3,0,   0,0,0,0, 4,5,6,0,     4,5,6,3, 1,2,3,0,
    4,5,6,15, 7,8,9,0,
  );
  const expected = "\x1b[1;1H\x1b[38;2;4;5;6;48;2;1;2;3m▆▂▄ █" + GLYPH_CHARS[3] + "\x1b[48;2;7;8;9m▀";
  for (const native of [false, true]) {
    const b = new OctantBackend();
    b.useNative = native;
    await b.reset(g);
    const { ansi } = await b.render(px, 2*g.cols, g.rows);
    expect(new TextDecoder().decode(ansi)).toBe(expected);
    const screen = new AnsiScreen(g.cols, g.rows);
    screen.write(ansi);
    verifyCells(px, screen, g);
    expect((await b.render(px, 2*g.cols, g.rows)).ansi.length).toBe(0);
  }
});

test("solid runs pay for a new background only when enough spaces are being written", async () => {
  const g = { cols: 11, rows: 1, top: 0, left: 0 };
  const px = new Uint8Array(g.cols * 8);
  px.set([255, 128, 140, 15, 1, 2, 3, 0]);
  for (let i = 1; i < g.cols; i++) px.set([255, 128, 140], i * 8 + 4);
  for (const native of [false, true]) {
    const b = new OctantBackend(1, 0);
    b.useNative = native;
    const screen = new AnsiScreen(g.cols, g.rows);
    await b.reset(g);
    const draw = async (cells: Uint8Array) => {
      const { ansi } = await b.render(cells, 2 * g.cols, 1);
      screen.write(ansi);
      verifyCells(cells, screen, g);
      return new TextDecoder().decode(ansi);
    };
    expect(await draw(px)).toEndWith("\x1b[48;2;255;128;140m" + " ".repeat(10));
    const nine = px.slice();
    nine[0] = 0;
    for (let i = 1; i < 10; i++) nine[i * 8 + 4] = 0;
    await draw(nine);
    expect(await draw(px)).toEndWith("█".repeat(9));
  }
});

test("large unaligned octant grids produce identical ANSI through dense and sparse edits", async () => {
  const g = { cols: 509, rows: 179, left: 2, top: 1 };
  const native = new OctantBackend(1, 0), reference = new OctantBackend(1, 0);
  reference.useNative = false;
  for (const b of [native, reference]) await b.reset(g);
  const screen = new AnsiScreen(g.cols + g.left, g.rows + g.top);
  const cells = g.cols * g.rows;
  const px = new Uint8Array(cells * 8 + 3).subarray(3);
  async function compare() {
    const { ansi } = await native.render(px, g.cols * 2, g.rows);
    const expected = await reference.render(px, g.cols * 2, g.rows);
    expect(Buffer.compare(ansi, expected.ansi)).toBe(0);
    screen.write(ansi);
    verifyCells(px, screen, g);
    return ansi.length;
  }
  for (let i = 0; i < cells; i++) {
    const p = i % GLYPH_CHARS.length;
    px.set([i, i * 3, i * 5, p, i * 7, i * 11, i * 13, p >> 8], 8 * i);
  }
  expect(await compare()).toBeGreaterThan(2_000_000);
  expect(await compare()).toBe(0);
  // Some cells keep a pen, some swap, and others are skipped entirely.
  for (let i = 0; i < cells; i++) {
    const j = i * 8;
    if (i % 5) px[j + 4] ^= 17;
    if (i % 7) px[j] ^= 239;
    if (i % 13 === 0) px.copyWithin(j, j + 4, j + 7);
  }
  await compare();
  px[8] ^= 127;
  await compare();
  // No safe split when every changed cell shares a pen.
  for (let i = 0; i < px.length; i += 8) px.set([0, 1, 2, 15, i, i >> 8, i >> 16, 0], i);
  await compare();
});

test("large ANSI writes preserve cursor, pens and repeat across row splits and serial fallback", () => {
  const rows = 140, cols = 541;
  const line = "\x1b[38;2;111;122;133;48;2;144;155;166m▀".repeat(cols - 4);
  const lines = Array.from({ length: rows }, (_, i) => text(`\x1b[${i + 1};2H${line}`));
  const bulk = new AnsiScreen(cols, rows), serial = new AnsiScreen(cols, rows);
  for (const special of ["", "\x1b[7m", "\x1b[2J", "\x1b[135;3HA", "\nB"]) {
    const parts = [...lines];
    if (special) parts.splice(20, 0, text(special));
    bulk.write(Buffer.concat(parts));
    for (const part of parts) serial.write(part);
    for (const s of [bulk, serial]) s.write(text("\x1b[2bZ\x1b[0m"));
    expect(Buffer.compare(new Uint8Array(bulk.cells.buffer), new Uint8Array(serial.cells.buffer))).toBe(0);
  }
  expect(() => bulk.write(Buffer.concat([...lines, text("\x1b[65536H")]))).toThrow("Malformed");
});

test("native, local and reference encoders reject invalid inputs without changing their screen record", async () => {
  for (const mode of ["native", "fast", "js"]) {
    const encoder = new OctantBackend();
    encoder.useNative = mode !== "js";
    if (mode === "fast") encoder.setDisplay({ ...headlessCaps(), terminal: "fast" });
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

test("padded SGR parses every intensity in both pens, including short final sequences", () => {
  const s = new AnsiScreen(256, 2);
  const n = (v: number) => String(v).padStart(3, "0");
  const stream = Array.from({ length: 256 }, (_, i) => {
    const rgb = [n(i), n(255 - i), n(i ^ 127)];
    return [`\x1b[48;2;${rgb.join(";")}m `, `\x1b[38;2;${rgb.join(";")};48;2;${rgb.reverse().join(";")}m▀`];
  });
  for (let y = 0; y < 2; y++) {
    s.write(text(`\x1b[${y+1};1H` + stream.map(row => row[y]).join("")));
    for (let i = 0; i < 256; i++) {
      const rgb = (i << 16) | ((255 - i) << 8) | (i ^ 127);
      const at = 2 * (256*y + i);
      expect(s.cells[at + 1 - y] & 0xffffff).toBe(rgb);
      if (y) expect(s.cells[at + 1]).toBe(((i ^ 127) << 16) | ((255 - i) << 8) | i);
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
    text("\x1b[48;2;256;009;111m     "), text("\x1b[48;2;000;00/;000m     "),
    text("\x1b[38;2;000;199;301;48;2;000;001;000m▀   "), text("\x1b[38;2;000;099;001;48;2;000;998;000m▀   "),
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
