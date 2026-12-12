import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeEncoder } from "../src/backends/native";
import { libraryPath, RasterminalBackend } from "../src/backends/rasterminal";
import { headlessCaps } from "../src/caps";
import { AnsiScreen } from "../src/fast/screen";
import { PageHost, type PageHostEvents } from "../src/host";
import { FORMAT_OCTANT_CELLS, FORMAT_RGBA8_BOTTOM_UP, FRAME_HEADER_BYTES, type HostToPage, writeFrameHeader } from "../src/protocol";
import { riverPage, riverPath } from "../src/river";
import { Session } from "../src/session";
import { TerminalSession, type TerminalHandlers } from "../src/terminal";
import { loadHalfFrames } from "./block-frames";
import { verifyHalves } from "./verify_cells";

test("switching during a terminal write keeps each backend's frames and resolution separate", async () => {
  // Keep first-use compilation out of the simulated frame timings. A long
  // first frame can trigger a separate HUD write before the third frame.
  nativeEncoder();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-"));
  const labels: string[] = [];
  // Simulate the browser credit protocol and a slow tty. Use the actual session
  // loop, encoders, frame decoder and HUD with no graphical dependencies.
  const page = spyOn(PageHost.prototype, "start").mockImplementation(async function(this: PageHost) {
    const { ev } = this as unknown as { ev: PageHostEvents };
    this.launchBrowser = () => {};
    Object.defineProperty(this, "connected", { value: true });
    let cfg: Extract<HostToPage, { t: "config" }>, frameId = 0;
    this.send = m => {
      if (m.t === "config") cfg = m;
      if (m.t !== "credit") return;
      const oct = cfg.mode === "octant";
      const width = oct ? cfg.cols * 2 : cfg.width, height = oct ? cfg.rows : cfg.height;
      const buf = new Uint8Array(FRAME_HEADER_BYTES + width * height * 4);
      writeFrameHeader(new DataView(buf.buffer), {
        format: oct ? FORMAT_OCTANT_CELLS : FORMAT_RGBA8_BOTTOM_UP, generation: cfg.generation, frameId: ++frameId,
        captureTime: performance.timeOrigin + performance.now(), width, height, stride: width * 4, inputSeq: 0,
        renderMs: oct ? 7 : 2, readbackMs: 0,
      });
      queueMicrotask(() => ev.onFrame(buf));
    };
  });
  const tty = spyOn(TerminalSession.prototype, "start").mockImplementation(async function(this: TerminalSession) {
    const { h } = this as unknown as { h: TerminalHandlers };
    this.display = headlessCaps();
    this.cols = 120; this.rows = 11;
    this.write = async parts => {
      const text = Buffer.concat(Array.isArray(parts) ? parts : [parts]).toString();
      labels.push(text.includes("half-block") ? "half-block" : text.includes("octant") ? "octant" : "?");
      if (labels.length === 3) h.onHostKey("cycle-backend");
      await Bun.sleep(2);
    };
  });
  try {
    const s = new Session({ backends: ["half-block", "octant"], scene: "world", fps: 1000,
      angle: "default", glyphs: "octants", threads: 1, tolerance: 0, ss: 1, simplicity: 0, hysteresis: 0,
      samplePx: 1, sampling: "dots", fixedDt: 1 / 60, maxFrames: 6, sink: false, autopilot: true, logDir: dir });
    const stats = await s.run();
    expect(stats.errors).toEqual([]);
    expect(stats.backend).toBe("mixed");
    expect(stats.grid).toBe("120x10");
    expect(stats.capture).toBe("mixed");
    expect(stats.runs).toMatchObject([
      { frames: 3, capture: "120x20", ms: { pageRender: { p50: 2 } } },
      { frames: 3, capture: "240x40", ms: { pageRender: { p50: 7 } } },
    ]);
    expect(labels).toEqual(["half-block", "half-block", "half-block", "octant", "octant", "octant"]);
  } finally {
    page.mockRestore(); tty.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("River defaults to the self-contained game in this checkout", () => {
  const file = riverPath();
  expect(file).toBe(path.resolve(import.meta.dir, "../examples/river/index.html"));
  const { html } = riverPage(file);
  expect(html.indexOf('<script src="/app.js"></script>')).toBe(html.indexOf("<script"));
  expect(html.includes("data:image/jpeg;base64,")).toBe(true);
});

test("the river adapter injects before the game's script and leaves the original file intact", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "river-html-"));
  try {
    const file = path.join(dir, "river.html");
    const game = '<!doctype html><head lang="en"><script>window.__app = {setQuality(){}}</script></head>';
    fs.writeFileSync(file, game);
    const result = riverPage(riverPath(file));
    expect(result.html).toBe(game.replace("<script>", '<script src="/app.js"></script><script>'));
    expect(result.sha256).toBe(new Bun.CryptoHasher("sha256").update(game).digest("hex"));
    expect(fs.readFileSync(file, "utf8")).toBe(game);
    fs.writeFileSync(file, "<head></head>");
    expect(() => riverPage(file)).toThrow("3d-scene");
    expect(() => riverPath(path.join(dir, "missing.html"))).toThrow("HTML");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("block replay rejects inconsistent or truncated source frames and keeps the captured grid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "river-blocks-"));
  try {
    const meta = { cols: 3, rows: 2, width: 3, height: 4, frames: 3, cellW: 1, cellH: 2, layout: "RGBA8, rows bottom-up" };
    const writeMeta = (values: Partial<typeof meta>) =>
      fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ ...meta, ...values }));
    for (const bad of [{ width: 6 }, { cellW: 2 }, { height: 5 }, { layout: "top-down" }, { frames: 1 }]) {
      writeMeta(bad);
      expect(() => loadHalfFrames(dir)).toThrow("one pixel per half-cell");
    }
    writeMeta({});
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, "frame_000" + i + ".rgba"), Buffer.alloc(i === 2 ? 47 : 48, i));
    expect(loadHalfFrames(dir, 2).grid).toEqual({ cols: 3, rows: 2, top: 0, left: 0 });
    expect(() => loadHalfFrames(dir)).toThrow("Incomplete frame 2");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!fs.existsSync(libraryPath))("Rasterminal emits exact text through live full, unchanged, sparse and resized frames", async () => {
  const engine = new RasterminalBackend();
  try {
    expect(() => engine.setDisplay(headlessCaps({ colors: "256" }))).toThrow("truecolor");
    engine.setDisplay(headlessCaps({ colors: "truecolor", glyphs: "halfblock" }));
    for (const cols of [67, 7]) {
      const grid = { cols, rows: 5, top: 0, left: 0 };
      const screen = new AnsiScreen(cols, grid.rows);
      const pixels = new Uint8Array(cols * grid.rows * 8);
      for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 71 + 139) & 255;
      await engine.reset(grid);
      await expect(engine.reset({ ...grid, left: 1 })).rejects.toThrow("grid");
      await expect(engine.render(pixels, cols + 1, 10)).rejects.toThrow("size");
      const draw = async () => {
        const { ansi } = await engine.render(pixels, cols, grid.rows * 2);
        expect(Buffer.from(ansi).includes("\x1b[?2026")).toBe(false);
        screen.write(ansi);
        screen.write(Buffer.from("\x1b[0m"));
        verifyHalves(pixels, screen, grid, 1);
        return ansi.length;
      };
      const full = await draw();
      expect(full).toBeGreaterThan(0);
      expect(await draw()).toBeLessThan(full);
      pixels[0] ^= 1;
      pixels[pixels.length - 2] ^= 255;
      expect(await draw()).toBeLessThan(full);
      pixels.fill(0);
      await draw();
      pixels.fill(255);
      await draw();
    }
  } finally { await engine.dispose(); }
});

test("Rasterminal comparisons reject settings that change the source or discard colors", () => {
  for (const args of [["--tolerance", "1"], ["--pace", "auto"], ["--ss", "2"]]) {
    const p = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "bench", "--sink",
      "--backend", "rasterminal,half-block", ...args], { timeout: 5000, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain("--pace off --tolerance 0 --ss 1");
  }
});
