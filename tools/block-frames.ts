// Share validated captures between the native encoder timer and the terminal replay.
import fs from "node:fs";
import path from "node:path";
import { MAX_FRAME_PIXELS } from "../src/protocol";

export function loadHalfFrames(dir: string, limit = Infinity) {
  const source = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  const { cols, rows, width, height, frames } = source;
  if (![cols, rows, frames].every(n => Number.isSafeInteger(n) && n > 0) || cols > 65535 || rows > 32767 ||
      width !== cols || height !== rows * 2 || width * height > MAX_FRAME_PIXELS || frames < 3 ||
      source.cellW !== 1 || source.cellH !== 2 || source.layout !== "RGBA8, rows bottom-up")
    throw new Error("Expected at least three bottom-up RGBA frames with one pixel per half-cell");
  const data: Buffer[] = [];
  for (let i = 0; i < Math.min(frames, limit); i++) {
    const pixels = fs.readFileSync(path.join(dir, "frame_" + String(i).padStart(4, "0") + ".rgba"));
    if (pixels.length !== width * height * 4) throw new Error("Incomplete frame " + i);
    data.push(pixels);
  }
  return { source, data, grid: { cols, rows, top: 0, left: 0 } };
}
