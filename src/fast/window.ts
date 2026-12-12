// Optional in-process terminal. It accepts exactly the same complete ANSI
// writes as the tty writer. Only this terminal owns its screen and glyph font.
import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";
import { GLYPH_TABLE } from "../backends/glyph-table";
import { headlessCaps, type Overrides } from "../caps";
import { compileLibrary } from "../native";
import { codeForCodepoint, hostKeys, type TerminalHandlers } from "../terminal";
import { AnsiScreen, CHARS } from "./screen";

const { ptr, i32, cstring, void: nothing } = FFIType;
const symbols = {
  open_window: { args: [i32, ptr, ptr, ptr, i32], returns: i32 },
  window_error: { args: [], returns: cstring },
  finish_text: { args: [], returns: nothing },
  close_window: { args: [], returns: nothing },
  drawable_size: { args: [ptr], returns: nothing },
  next_event: { args: [ptr], returns: i32 },
  present_text: { args: [ptr, i32, i32, i32], returns: i32 },
} as const;

function loadWindow() {
  const pkg = Bun.spawnSync(["pkg-config", "--cflags", "--libs", "sdl2", "gl", "freetype2"]);
  if (pkg.exitCode) throw new Error(`--term fast requires SDL2, OpenGL and FreeType development headers: ${pkg.stderr}`);
  const lib = compileLibrary(path.join(import.meta.dir, "window.c"), pkg.stdout.toString().trim().split(/\s+/));
  return dlopen(lib, symbols);
}

function font() {
  const match = Bun.spawnSync(["fc-match", "-f", "%{file}", "monospace"]);
  if (match.exitCode || !match.stdout.length) throw new Error("--term fast needs a monospace font and fc-match");
  const file = Buffer.concat([match.stdout, Buffer.of(0)]);
  // Use the same generated 8x16 font as the evaluation and pty tools.
  const npy = fs.readFileSync(path.join(import.meta.dir, "../../tools/glyphs/masks-8x16.npy"));
  const offset = 10 + npy.readUInt16LE(8);
  if (npy[6] !== 1 || npy.length - offset !== GLYPH_TABLE.length * 128 * 4)
    throw new Error("Glyph masks do not match the character table");
  const masks = new Float32Array(npy.buffer, npy.byteOffset + offset, GLYPH_TABLE.length * 128);
  const atlas = new Float32Array(CHARS.length * 128);
  const codes = new Uint32Array(CHARS.length);
  atlas.set(masks);
  for (let i = GLYPH_TABLE.length; i < CHARS.length; i++) {
    const cp = CHARS[i].codePointAt(0)!;
    if (cp >= 0x1fb00 && cp < 0x1fb3c) {
      let bits = cp - 0x1fb00 + 1;
      if (bits >= 21) bits++; // ▌ and ▐ already have block-element code points
      if (bits >= 42) bits++;
      for (let y = 0; y < 16; y++) for (let x = 0; x < 8; x++) {
        const bit = Math.floor((y + 0.5) * 3 / 16) * 2 + (x >> 2);
        atlas[i * 128 + y * 8 + x] = (bits >> bit) & 1;
      }
    } else codes[i] = cp; // system font for ordinary text
  }
  return { file, codes, atlas };
}

export interface FastWindowOptions { fontSize: number; windowed: boolean }
const functional = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft", "ControlLeft", "AltLeft"];

export class FastTerminal {
  private lib = loadWindow();
  private api = this.lib.symbols;
  private screen!: AnsiScreen;
  private timer?: ReturnType<typeof setInterval>;
  private event = new Int32Array(3);
  private active = false;
  private cellWidth: number;
  private paintedWidth = 0;
  readonly display;
  readonly caps;
  readonly probeMs = 0;
  cols = 0;
  rows = 0;

  constructor(private h: TerminalHandlers, private opts: FastWindowOptions, overrides: Overrides = {}) {
    this.cellWidth = Math.round(opts.fontSize * 2);
    if (!Number.isFinite(this.cellWidth) || this.cellWidth < 2 || this.cellWidth > 128)
      throw new Error("--term fast needs --font-size between 1 and 64");
    this.display = { ...headlessCaps(overrides), terminal: "fast", reasons: ["local ANSI terminal with built-in octant font"] };
    this.caps = { termProgram: "fast", syncUpdate: true, kittyKeyboard: false, sgrPixels: false,
      cellPx: { w: this.cellWidth, h: this.cellWidth * 2 } };
  }

  async start() {
    const { file, codes, atlas } = font();
    this.active = true;
    try {
      if (!this.api.open_window(this.opts.windowed ? 1 : 0, file, codes, atlas, codes.length))
        throw new Error(`--term fast: ${this.api.window_error()}`);
      this.resize();
      this.timer = setInterval(() => this.poll(), 4);
      process.on("SIGTERM", this.quit);
      process.on("SIGINT", this.quit);
    } catch (e) { this.restore(); throw e; }
  }

  private quit = () => this.h.onHostKey("quit");

  private resize() {
    this.api.drawable_size(this.event);
    const [width, height] = this.event, w = this.cellWidth;
    // Keep the single HUD line readable even at 2x4 px per scene cell.
    const cols = Math.max(1, Math.floor(width / w));
    const rows = Math.max(2, 1 + Math.floor((height - Math.max(16, 2 * w)) / (2 * w)));
    if (cols === this.cols && rows === this.rows) return;
    const first = !this.cols;
    this.cols = cols;
    this.rows = rows;
    if (!first) this.h.onResize(cols, rows);
  }

  private poll() {
    for (;;) {
      const type = this.api.next_event(this.event);
      const [key, down, repeat] = this.event;
      if (!type) return;
      if (type === 1) return this.quit();
      // Repaint the previous complete screen until the new geometry is ready.
      if (type === 2) { this.resize(); if (this.screen) this.draw(); }
      if (type === 3) this.h.onInput({ type: "blur" });
      if (type === 4) {
        if (key === 45 || key === 61 || key === 43) { // - / = / + zoom
          if (down && !repeat) {
            this.cellWidth = Math.max(2, Math.min(128, this.cellWidth + (key === 45 ? -1 : 1)));
            this.caps.cellPx = { w: this.cellWidth, h: this.cellWidth * 2 };
            this.resize();
          }
          continue;
        }
        const hotkey = key < 128 && hostKeys[String.fromCharCode(key)];
        if (hotkey) { if (down && !repeat) this.h.onHostKey(hotkey); continue; }
        const code = functional[key - 128] ?? codeForCodepoint(key);
        if (code) this.h.onInput({ type: "key", code, down: !!down, repeat: !!repeat });
      }
      if (type === 5) this.h.onInput({ type: "look", dx: key / 8, dy: down / 8 });
      if (type === 6) this.h.onInput({ type: "wheel", delta: -key });
      if (type === 7) this.h.onInput({ type: "drag", down: !!key });
    }
  }

  private draw() {
    const error = this.api.present_text(this.screen.cells, this.screen.cols, this.screen.rows, this.paintedWidth);
    if (error) throw new Error(`Fast terminal OpenGL error ${error}`);
  }

  async write(chunk: Uint8Array | Uint8Array[]) {
    if (!this.screen || this.screen.cols !== this.cols || this.screen.rows !== this.rows)
      this.screen = new AnsiScreen(this.cols, this.rows);
    this.paintedWidth = this.cellWidth;
    for (const p of Array.isArray(chunk) ? chunk : [chunk]) this.screen.write(p);
    this.draw();
  }
  async drain() { if (this.active) this.api.finish_text(); }

  restore() {
    if (!this.active) return;
    this.active = false;
    clearInterval(this.timer);
    process.off("SIGTERM", this.quit);
    process.off("SIGINT", this.quit);
    this.api.close_window();
  }
}
