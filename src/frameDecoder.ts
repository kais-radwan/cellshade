import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as HEADER, MIN_DELTA_BYTES, type FrameHeader } from "./protocol";
import { loadPacker } from "./sdk/packet";

/** Expand every message in receive order, even when the presentation slot
 *  skips a frame. OctantBackend reads its input synchronously. The expanded
 *  view is valid up to the next decode, just like its output until render. */
export class FrameDecoder {
  private base?: Uint8Array;
  private last?: FrameHeader;
  private codec?: ReturnType<typeof loadPacker>;
  private expanded?: Uint8Array;
  private wire?: Uint8Array;

  reset() { this.base = this.last = undefined; }

  /** Negotiate the new format only if we can allocate its bounded scratch
   *  area. Keep the expanded grid here between frames, even across pair
   *  deltas, so only the compressed payload needs a copy in steady state. */
  prepareResiduals(bytes: number) {
    if (bytes < MIN_DELTA_BYTES) return false;
    if (this.codec === undefined) this.codec = loadPacker();
    if (!this.codec) return false;
    const size = HEADER + bytes;
    if (this.expanded?.length === size) return true;
    const memory = this.codec.memory;
    const extra = 2 * size + 32 - memory.buffer.byteLength;
    try {
      if (extra > 0) memory.grow(Math.ceil(extra / 65536));
      this.expanded = new Uint8Array(memory.buffer, 0, size);
      this.wire = new Uint8Array(memory.buffer, size, size);
      return true;
    } catch { return false; }
  }

  decode(message: Uint8Array, h: FrameHeader): Uint8Array {
    if (!h.delta) {
      this.base = h.format === FORMAT_OCTANT_CELLS ? message : undefined;
      this.last = h;
      return message;
    }
    const prev = this.last;
    const base = this.base;
    // A truncated delta must invalidate the chain even if a caller retries.
    this.reset();
    if (!base || !prev || prev.generation !== h.generation || ((prev.frameId + 1) >>> 0) !== h.frameId ||
        prev.width !== h.width || prev.height !== h.height) throw new Error("missing octant delta base");
    let out = base;
    if (h.residuals) {
      if (!this.prepareResiduals(base.length - HEADER)) throw new Error("octant residual codec unavailable");
      out = this.expanded!;
      if (base !== out) out.set(base);
      this.wire!.set(message);
      if (!this.codec!.expand(HEADER, out.length + HEADER, message.length - HEADER, out.length - HEADER))
        throw new Error("residual payload length mismatch");
    } else {
      // Bun normally gives the full frame a word-aligned buffer. Handle
      // a subarray from other WebSocket implementations as well.
      if (base.byteOffset % 4) out = new Uint8Array(base);
      this.expandPairs(message, out);
    }
    out.set(message.subarray(0, HEADER));
    out[6] = 0;
    this.last = h;
    this.base = out;
    return out;
  }

  private expandPairs(message: Uint8Array, out: Uint8Array) {
    const dst = new Uint32Array(out.buffer, out.byteOffset + HEADER, (out.length - HEADER) / 4);
    const view = new DataView(message.buffer, message.byteOffset, message.length);
    let pos = HEADER;
    let offset = 0;
    for (; offset + 64 <= dst.length; offset += 64) {
      let mask = view.getUint16(pos, true);
      pos += 2;
      while (mask) {
        const i = offset + (31 - Math.clz32(mask & -mask)) * 4;
        mask &= mask - 1;
        dst[i] = view.getUint32(pos, true);
        dst[i + 1] = view.getUint32(pos + 4, true);
        dst[i + 2] = view.getUint32(pos + 8, true);
        dst[i + 3] = view.getUint32(pos + 12, true);
        pos += 16;
      }
    }
    if (message.length - pos !== (dst.length - offset) * 4) throw new Error("delta payload length mismatch");
    out.set(message.subarray(pos), HEADER + offset * 4);
  }
}
