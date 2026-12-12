// A bounded, one-column-per-character terminal for the project's ANSI output.
// The renderer and tests read the same screen. There is no pixel input path.
import { dlopen, FFIType } from "bun:ffi";
import path from "node:path";
import { compileThreaded } from "../native";
import { GLYPH_TABLE } from "../backends/glyph-table";
import { xterm256 } from "../palette";

const { ptr, i32 } = FFIType;
const api = {
  feed_ansi: { args: [ptr, i32, ptr, i32, i32, ptr, ptr, ptr], returns: i32 },
} as const;
let lib: ReturnType<typeof dlopen<typeof api>> | undefined;
function parser() {
  lib ??= dlopen(compileThreaded(path.join(import.meta.dir, "ansi.c")), api);
  return lib.symbols.feed_ansi;
}

// Preserve the fitted octant indices, then add the worker's sextants and HUD.
export const CHARS = [...new Set([...GLYPH_TABLE,
  ...Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x1fb00 + i)),
  ...Array.from({ length: 95 }, (_, i) => String.fromCodePoint(32 + i)), "→", "·", "≤"])];
const codes = new Uint16Array(0x20000).fill(0xffff);
CHARS.forEach((ch, i) => { codes[ch.codePointAt(0)!] = i; });
const palette = Uint32Array.from({ length: 256 }, (_, i) => {
  const [r, g, b] = xterm256(i);
  return (r << 16) | (g << 8) | b;
});

export class AnsiScreen {
  readonly cells: Uint32Array;
  private state = new Uint32Array([0, 0, palette[7], palette[0], 0, 0]);
  private feed = parser();

  constructor(readonly cols: number, readonly rows: number) {
    if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535) || cols * rows > 4096 * 2304)
      throw new Error(`Invalid terminal dimensions ${cols}x${rows}`);
    this.cells = new Uint32Array(cols * rows * 2);
  }

  write(ansi: Uint8Array) {
    if (!ansi.length) return;
    const rc = this.feed(ansi, ansi.length, this.cells, this.cols, this.rows, this.state, codes, palette);
    if (rc) throw new Error(rc === -2 ? "Unsupported character in fast terminal" : "Malformed or unsupported terminal escape");
  }
}
