import type { GridSpec } from "../src/backends/types";
import type { AnsiScreen } from "../src/fast/screen";

// The fitter emits bottom-up rows. The ANSI screen is top-down, and may
// use a complementary octant with foreground/background exchanged.
export function verifyCells(px: Uint8Array, screen: AnsiScreen, grid: GridSpec, tol = 0) {
  const { cols, rows, top, left } = grid;
  if (px.length !== cols * rows * 8 || top + rows > screen.rows || left + cols > screen.cols)
    throw new Error("frame and terminal grid do not match");
  for (let y = 0; y < rows; y++) {
    let src = (rows - y - 1) * cols * 8;
    let dst = ((y + top) * screen.cols + left) * 2;
    for (let x = 0; x < cols; x++, src += 8, dst += 2) {
      const p = px[src + 3] | (px[src + 7] << 8);
      const f = screen.cells[dst], b = screen.cells[dst + 1];
      const actual = (f >>> 24) | ((b >>> 24) << 8);
      const flip = p < 256 && actual === (p ^ 255);
      if (!flip && actual !== p) throw new Error(`glyph at ${x},${y} was ${actual}, expected ${p}`);
      if ((p !== 0 && !within(flip ? b : f, px, src, tol)) || !within(flip ? f : b, px, src + 4, tol))
        throw new Error(`colour mismatch at ${x},${y} (glyph ${p}, tolerance ${tol})`);
    }
  }
}

function within(word: number, px: Uint8Array, i: number, tol: number) {
  return Math.abs(((word >>> 16) & 255) - px[i]) <= tol &&
    Math.abs(((word >>> 8) & 255) - px[i + 1]) <= tol && Math.abs((word & 255) - px[i + 2]) <= tol;
}

/** Compare the decoded top and bottom colours with the source RGBA samples.
 * A space exposes the same background in both halves of the cell. */
export function verifyHalves(px: Uint8Array, screen: AnsiScreen, grid: GridSpec, ss: number, tol = 0) {
  const { cols, rows, top, left } = grid;
  const width = cols * ss, height = rows * ss * 2, inv = 1 / (ss * ss);
  if (px.length !== width * height * 4 || top + rows > screen.rows || left + cols > screen.cols)
    throw new Error("half-block frame and terminal grid do not match");
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const dst = ((top + y) * screen.cols + left + x) * 2;
    const fg = screen.cells[dst], bg = screen.cells[dst + 1];
    const pattern = (fg >>> 24) | ((bg >>> 24) << 8);
    if (pattern !== 0 && pattern !== 15) throw new Error(`unexpected half-block at ${x},${y}`);
    for (let half = 0; half < 2; half++) {
      const visible = pattern && half === 0 ? fg : bg;
      for (let channel = 0; channel < 3; channel++) {
        let sum = 0;
        for (let dy = 0; dy < ss; dy++) {
          const row = height - 1 - (2 * y + half) * ss - dy;
          for (let dx = 0; dx < ss; dx++) sum += px[(row * width + x * ss + dx) * 4 + channel];
        }
        if (Math.abs(Math.round(sum * inv) - ((visible >>> (16 - channel * 8)) & 255)) > tol)
          throw new Error(`half-block colour mismatch at ${x},${y} half ${half}, tolerance ${tol}`);
      }
    }
  }
}
