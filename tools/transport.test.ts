import { expect, test } from "bun:test";
import { FrameDecoder } from "../src/frameDecoder";
import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as H, readFrameHeader, writeFrameHeader } from "../src/protocol";
import { FramePacket } from "../src/sdk/packet";

function message(packet: FramePacket, bytes: Uint8Array, id: number, gen = 1, enabled = true) {
  packet.pixels(bytes.length, enabled).set(bytes);
  const msg = packet.finish();
  writeFrameHeader(new DataView(msg.buffer, msg.byteOffset, H), {
    format: FORMAT_OCTANT_CELLS, generation: gen, frameId: id, delta: msg.length < bytes.length + H,
    width: bytes.length / 4, height: 1, stride: bytes.length, inputSeq: 0, captureTime: 0, renderMs: 0, readbackMs: 0,
  });
  // Copy like WebSocket.send, but deliberately offset the receiver's view.
  const copy = new Uint8Array(msg.length + 1).subarray(1);
  copy.set(msg);
  return copy;
}

test("lossless cell packets handle every mask bit, the literal tail and full replacements", () => {
  const p = new FramePacket(), d = new FrameDecoder();
  const px = new Uint8Array(65536 + 31 * 8);
  let frame = 0;
  function check(delta: boolean) {
    const incoming = message(p, px, ++frame);
    const h = readFrameHeader(incoming);
    expect(h.delta).toBe(delta);
    const expanded = d.decode(incoming, h);
    expect(readFrameHeader(expanded).delta).toBe(false);
    expect(Buffer.compare(expanded.subarray(H), px)).toBe(0);
  }
  check(false);
  check(true);
  for (let bit = 0; bit < 16; bit++) {
    px.fill(255, bit * 16, bit * 16 + 16);
    px[65535 - bit * 16] = bit + 1;
    px[px.length - 1] = bit + 100;
    check(true);
  }
  px.fill(96);
  check(false); // even the compressed alternative has to fit the message limit
  check(true);
});

test("decode all packets even when only the newest frame is presented", () => {
  const p = new FramePacket(), d = new FrameDecoder(), px = new Uint8Array(70000);
  for (const id of [0xfffffffe, 0xffffffff, 0]) {
    px[id % px.length] = 255;
    const data = message(p, px, id);
    const expanded = d.decode(data, readFrameHeader(data));
    if (id === 0) expect(Buffer.compare(expanded.subarray(H), px)).toBe(0);
  }
  p.reset(); d.reset();
  const first = message(p, px, 1, 2);
  expect(readFrameHeader(first).delta).toBe(false);
  expect(d.decode(first, readFrameHeader(first)).subarray(H)).toEqual(px);
  expect(readFrameHeader(message(p, new Uint8Array(131072), 2, 2)).delta).toBe(false);
  expect(readFrameHeader(message(p, new Uint8Array(131072), 3, 2, false)).delta).toBe(false);
  expect(readFrameHeader(message(p, new Uint8Array(64), 4, 2)).delta).toBe(false);
});

test("missing base, generation change, damaged mask, invalid flags and truncation fail closed", () => {
  const p = new FramePacket(), px = new Uint8Array(65536);
  const first = message(p, px, 1), diff = message(p, px, 2);
  const h = readFrameHeader(diff);
  const fresh = () => {
    const d = new FrameDecoder();
    d.decode(first, readFrameHeader(first));
    return d;
  };
  expect(() => new FrameDecoder().decode(diff, h)).toThrow("base");
  expect(() => fresh().decode(diff, { ...h, generation: 2 })).toThrow("base");
  expect(() => fresh().decode(diff, { ...h, frameId: 3 })).toThrow("base");
  expect(() => readFrameHeader(diff.subarray(0, -1))).toThrow("length");
  const d = fresh();
  diff[H] = 1;
  expect(() => d.decode(diff, h)).toThrow();
  diff[H] = 0;
  expect(() => d.decode(diff, h)).toThrow("base");
  diff[6] = 2;
  expect(() => readFrameHeader(diff)).toThrow("encoding");
});
