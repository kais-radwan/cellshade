// Backend contract: normalised RGBA frames in (bottom-up rows, exactly cols*cellW x rows*cellH pixels),
// ANSI diff bytes for the grid out. Presentation scheduling and terminal I/O stay outside backends.
import type { DisplayCaps } from "../caps";

export interface GridSpec {
  cols: number;
  rows: number;
  top: number; // 0-based screen row of the grid's first row
  left: number;
}

export interface BackendOutput {
  /** Diff bytes for this frame. Valid until the next render() call. */
  ansi: Uint8Array;
  renderMs: number;
  encodeMs: number;
}

export interface Backend {
  readonly name: string;
  readonly description: string;
  /** Rendered pixels per terminal cell this backend expects (for a grid of cols x rows). */
  cellRaster(grid?: { cols: number; rows: number }): { w: number; h: number };
  init(): Promise<void>;
  /** New grid or discontinuity: drop temporal state and the record of what the screen shows. */
  reset(grid: GridSpec): Promise<void>;
  render(pixels: Uint8Array, width: number, height: number): Promise<BackendOutput>;
  dispose(): Promise<void>;
  /** Colour/glyph tier of the terminal (backends that cannot honour it keep their native output). */
  setDisplay?(d: DisplayCaps): void;
  /** Host diff tolerance (sRGB units per channel); adaptive pacing raises it on slow terminals. */
  setTolerance?(t: number): void;
  /** Terminal cell size in device pixels (null = unknown); may change cellRaster(). Called before every regrid. */
  setCellPx?(px: { w: number; h: number } | null): void;
}
