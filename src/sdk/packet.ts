// The optional SIMD module is bundled as text so an SDK build is still one
// browser script. Its source and rebuild command live in pack.c.
import binary from "./pack.wasm.txt" with { type: "text" };
import { FRAME_HEADER_BYTES as HEADER, MIN_DELTA_BYTES } from "../protocol";

type Packer = {
  memory: WebAssembly.Memory;
  pack(current: number, previous: number, output: number, bytes: number): number;
  residuals(current: number, previous: number, output: number, bytes: number): number;
  expand(base: number, wire: number, length: number, bytes: number): number;
};

export function loadPacker(): Packer | null {
  try {
    const module = new WebAssembly.Module(Uint8Array.from(atob(binary), (c) => c.charCodeAt(0)));
    return new WebAssembly.Instance(module).exports as Packer;
  } catch { return null; } // WebAssembly or SIMD unavailable
}

/** A pair of full GPU readbacks and one output buffer. Each configuration
 *  starts with a full frame. WebSocket.send copies before the next readback. */
export class FramePacket {
  private codec?: Packer | null;
  private current = new Uint8Array(0);
  private previous = -1;
  private size = 0;
  private fullFrames = 0;
  residuals = false;

  reset() { this.previous = -1; this.fullFrames = 0; this.residuals = false; }

  /** Return a view for gl.getBufferSubData, with room for a header before it. */
  pixels(bytes: number, allowDeltas: boolean, acquire?: (size: number) => Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    const size = bytes + HEADER;
    // When the mask was larger than a full frame, briefly read straight
    // into worker-owned storage. Reprobe with a fresh full base, so changing
    // back to sparse motion can never reference a detached readback.
    if (acquire && (!allowDeltas || bytes < MIN_DELTA_BYTES || this.fullFrames > 0 || this.codec === null)) {
      if (this.fullFrames) this.fullFrames--;
      this.previous = -1;
      this.size = 0;
      this.current = acquire(size);
      return this.current.subarray(HEADER);
    }
    if (allowDeltas && bytes >= MIN_DELTA_BYTES) {
      if (this.codec === undefined) this.codec = loadPacker();
      if (this.codec) {
        const memory = this.codec.memory;
        // Two readbacks and space for a width byte, one tag per four
        // cells, and all cells literal in the worst case.
        const extra = 3 * size + 1 + 8 * Math.floor(bytes / 256) - memory.buffer.byteLength;
        if (extra > 0) {
          try { memory.grow(Math.ceil(extra / 65536)); }
          catch {
            // A device short of memory can still send a single full buffer.
            this.codec = null;
            this.current = new Uint8Array(0);
            return this.pixels(bytes, false, acquire);
          }
        }
        if (size !== this.size) this.reset();
        this.size = size;
        this.current = new Uint8Array(memory.buffer, this.previous === 0 ? size : 0, size);
        return this.current.subarray(HEADER);
      }
    }
    this.reset();
    this.size = 0;
    if (this.current.length !== size) this.current = new Uint8Array(size);
    return this.current.subarray(HEADER);
  }

  /** True only while pixels() is cycling between the two attached WASM bases. */
  get alternating() { return this.size !== 0; }

  /** Worker input already carries a full-frame header. Copy raw pixels once
   *  into the alternating WASM bases, then send the output view directly.
   *  During dense cooldown or without SIMD, reuse the incoming lease as-is. */
  packReadback(frame: Uint8Array<ArrayBuffer>, allowResiduals: boolean) {
    const pixels = this.pixels(frame.length - HEADER, true, () => frame);
    if (pixels.buffer === frame.buffer) return frame;
    pixels.set(frame.subarray(HEADER));
    const message = this.finish(allowResiduals);
    if (message.length === frame.length) return frame;
    message.set(frame.subarray(0, HEADER));
    message[6] = this.residuals ? 3 : 1;
    return message;
  }

  /** Complete message storage, with the header still to be written. */
  finish(allowResiduals = false): Uint8Array<ArrayBuffer> {
    this.residuals = false;
    if (!this.size) return this.current;
    const previous = this.previous;
    this.previous = this.current.byteOffset;
    if (previous < 0) return this.current;
    const output = 2 * this.size;
    const bytes = this.size - HEADER;
    const compact = allowResiduals && this.codec!.residuals(this.previous + HEADER, previous + HEADER, output + HEADER, bytes);
    this.residuals = !!compact;
    const n = compact || this.codec!.pack(this.previous + HEADER, previous + HEADER, output + HEADER, bytes);
    if (n + HEADER >= this.size) {
      this.residuals = false;
      this.fullFrames = 8;
      return this.current;
    }
    this.fullFrames = 0;
    return new Uint8Array(this.current.buffer, output, n + HEADER);
  }
}
