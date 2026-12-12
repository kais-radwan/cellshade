import { FrameDecoder } from "../src/frameDecoder";
import { FramePacket } from "../src/sdk/packet";
import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as HEADER, readFrameHeader, writeFrameHeader } from "../src/protocol";

/** Exercise the actual wire format on fitted cells, including the first full frame.
 * Earlier packet codecs ignore the extra argument to finish(). */
export class PacketReplay {
  wireBytes = 0;
  fullBytes = 0;
  residualFrames = 0;
  private id = 0;

  constructor(private packet = new FramePacket(), private decoder = new FrameDecoder(), private residuals = true) {}

  frame(px: Uint8Array, { width, height }: { width: number; height: number }) {
    const p = this.packet;
    p.pixels(px.length, true).set(px);
    const msg = p.finish(this.residuals);
    writeFrameHeader(new DataView(msg.buffer, msg.byteOffset, HEADER), {
      format: FORMAT_OCTANT_CELLS, width, height, stride: width * 4,
      generation: 1, frameId: ++this.id, captureTime: 0, inputSeq: 0, renderMs: 0, readbackMs: 0,
      delta: msg.length < HEADER + px.length, residuals: p.residuals,
    });
    const wire = msg.slice(); // WebSocket.send copies before the next readback
    const h = readFrameHeader(wire);
    const decoded = this.decoder.decode(wire, h).subarray(HEADER);
    if (Buffer.compare(decoded, px)) throw new Error(`frame ${this.id} differs after transport`);
    this.wireBytes += msg.length;
    this.fullBytes += HEADER + px.length;
    if (h.residuals) this.residualFrames++;
    return decoded;
  }
}
