// Versioned binary protocols shared by the browser SDK, the Bun host and the Python glyph worker.
//
// Browser -> host (WebSocket binary message): one captured frame.
//   0  u32  magic 'TTF1'
//   4  u8   version (1)
//   5  u8   format (1 = RGBA8 raster, rows bottom-up as glReadPixels returns them;
//                   2 = octant cells: (2*cols) x rows RGBA8, even px = fg rgb + 2x4 pattern, odd px = bg rgb, bottom-up)
//   6  u16  flags (bit 0 = lossless changed-pair encoding of octant cells)
//   8  u32  generation (bumped by the host on resize / backend change; stale frames are dropped)
//   12 u32  frameId
//   16 f64  captureTime (epoch ms, performance.timeOrigin + performance.now())
//   24 u16  width
//   26 u16  height
//   28 u32  stride (bytes per row)
//   32 f32  renderMs (app simulation + render on the page)
//   36 f32  readbackMs (readPixels issue -> fence signalled -> bytes on the CPU)
//   40 u32  inputSeq (highest input event applied before this frame was rendered)
//   44 u32  reserved
//   48 ...  pixels, or changed pairs relative to frameId-1 of the same generation.
//           For each full 256-byte block, a little-endian 16-bit mask followed
//           by the indicated 16-byte pairs in order. The tail is always literal.
//
// Everything that is not a frame (config, credits, input, hello, errors) travels as JSON text messages.

export const FRAME_MAGIC = 0x31465454; // 'TTF1' little-endian
export const FRAME_VERSION = 1;
export const FORMAT_RGBA8_BOTTOM_UP = 1;
export const FORMAT_OCTANT_CELLS = 2;
export const FRAME_HEADER_BYTES = 48;
export const MAX_FRAME_PIXELS = 4096 * 2304; // hard bound on accepted frame size

export interface FrameHeader {
  format: number;
  delta?: boolean;
  generation: number;
  frameId: number;
  captureTime: number;
  width: number;
  height: number;
  stride: number;
  renderMs: number;
  readbackMs: number;
  inputSeq: number;
}

export function writeFrameHeader(view: DataView, h: FrameHeader): void {
  view.setUint32(0, FRAME_MAGIC, true);
  view.setUint8(4, FRAME_VERSION);
  view.setUint8(5, h.format);
  view.setUint16(6, h.delta ? 1 : 0, true);
  view.setUint32(8, h.generation, true);
  view.setUint32(12, h.frameId, true);
  view.setFloat64(16, h.captureTime, true);
  view.setUint16(24, h.width, true);
  view.setUint16(26, h.height, true);
  view.setUint32(28, h.stride, true);
  view.setFloat32(32, h.renderMs, true);
  view.setFloat32(36, h.readbackMs, true);
  view.setUint32(40, h.inputSeq, true);
  view.setUint32(44, 0, true);
}

/** Validates and parses a frame message; throws on anything malformed or out of bounds. */
export function readFrameHeader(buf: Uint8Array): FrameHeader {
  if (buf.byteLength < FRAME_HEADER_BYTES) throw new Error("frame shorter than header");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== FRAME_MAGIC) throw new Error("bad frame magic");
  if (view.getUint8(4) !== FRAME_VERSION) throw new Error("unsupported frame version");
  const format = view.getUint8(5);
  if (format !== FORMAT_RGBA8_BOTTOM_UP && format !== FORMAT_OCTANT_CELLS) throw new Error("unsupported pixel format");
  const flags = view.getUint16(6, true);
  if (flags > 1 || (flags && format !== FORMAT_OCTANT_CELLS)) throw new Error("unsupported frame encoding");
  const h: FrameHeader = {
    format, delta: flags === 1,
    generation: view.getUint32(8, true),
    frameId: view.getUint32(12, true),
    captureTime: view.getFloat64(16, true),
    width: view.getUint16(24, true),
    height: view.getUint16(26, true),
    stride: view.getUint32(28, true),
    renderMs: view.getFloat32(32, true),
    readbackMs: view.getFloat32(36, true),
    inputSeq: view.getUint32(40, true),
  };
  if (h.width === 0 || h.height === 0 || h.width * h.height > MAX_FRAME_PIXELS) throw new Error("frame size out of bounds");
  if (h.stride !== h.width * 4) throw new Error("unexpected stride");
  const bytes = h.stride * h.height, received = buf.byteLength - FRAME_HEADER_BYTES;
  if (h.delta) {
    const min = 2 * Math.floor(bytes / 256) + (bytes & 255);
    if (h.width % 2 || received < min || received >= bytes || (received - min) % 16) throw new Error("invalid delta length");
  } else if (received !== bytes) throw new Error("frame length mismatch");
  return h;
}

// Control messages (JSON).
export type HostToPage =
  | {
      t: "config"; generation: number; width: number; height: number; autopilot: boolean; scene: string;
      mode: "rgba" | "octant"; cols: number; rows: number; cellW: number; cellH: number; simplicity: number; hysteresis: number;
      /** >0: deterministic lockstep — the app advances exactly fixedDt per captured frame (dataset capture). */
      fixedDt: number;
      /** Physical width/height of the picture on screen. Use it for camera.aspect: terminal cells are not 1:2. */
      displayAspect: number;
      /** Octant mode: glyph indices the terminal's glyph tier can show (16-bit words over all indices; see cells.ts glyphMask). */
      glyphMask?: number[];
      /** Octant mode: fitter sample grid (sdk/octant.ts SampleGrid); cellW/cellH are multiples of it. Default "fine". */
      sampleGrid?: "fine" | "dots";
      /** The host can reconstruct lossless octant deltas before scheduling frames. */
      cellDeltas?: boolean;
    }
  | { t: "credit" }
  | { t: "input"; seq: number; event: TerminalInputEvent };

export type PageToHost =
  | { t: "hello"; gl: string; webgl2: boolean; userAgent: string; frameWorker?: boolean }
  | { t: "ready"; generation: number }
  | { t: "error"; message: string }
  | { t: "log"; level: string; message: string };

export type TerminalInputEvent =
  | { type: "key"; code: string; down: boolean; repeat?: boolean; synthetic?: boolean }
  | { type: "drag"; down: boolean }
  | { type: "look"; dx: number; dy: number }
  | { type: "wheel"; delta: number }
  | { type: "blur" }
  | { type: "pause"; paused: boolean };

// Host <-> Python glyph worker (stdin/stdout pipes), little-endian, 24-byte headers.
//   in:  u32 magic 'TTW1' | u8 type | u8[3] pad | u32 frameId | u16 width | u16 height | u16 top | u16 left | u32 payloadLen
//   out: u32 magic 'TTW1' | u8 type | u8[3] pad | u32 frameId | f32 renderMs | f32 encodeMs | u32 payloadLen
export const WORKER_MAGIC = 0x31575454; // 'TTW1'
export const WORKER_HEADER_BYTES = 24;
export const W_IN_FRAME = 1;
export const W_IN_RESET = 2;
export const W_IN_QUIT = 4;
export const W_OUT_FRAME = 1;
export const W_OUT_READY = 2;
export const W_OUT_ERROR = 3;
