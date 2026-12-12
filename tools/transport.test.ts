import { expect, test } from "bun:test";
import { FrameDecoder } from "../src/frameDecoder";
import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as H, readFrameHeader, writeFrameHeader } from "../src/protocol";
import { FramePacket } from "../src/sdk/packet";
import { openSocket } from "../src/sdk/socket";

test("an unavailable worker falls back to the direct loopback socket", async () => {
  const original = { Worker, WebSocket };
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  let url = "";
  class BlockedWorker {
    constructor() { throw new Error("workers disabled"); }
  }
  class DirectSocket {
    onopen?: () => void;
    constructor(address: string) { url = address; queueMicrotask(() => this.onopen?.()); }
  }
  try {
    Object.assign(globalThis, { Worker: BlockedWorker, WebSocket: DirectSocket });
    Object.defineProperty(globalThis, "location", { configurable: true, value: { host: "127.0.0.1:7777" } });
    const connection = await openSocket("test", true);
    expect(connection.worker).toBe(false);
    expect(url).toBe("ws://127.0.0.1:7777/ws?token=test");
  } finally {
    Object.assign(globalThis, original);
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("worker transfer recycles full-frame storage without detaching the readback or leaking a delta tail", async () => {
  let worker!: MockWorker;
  const sent: (string | Uint8Array)[] = [];
  let stopped = 0;
  class MockWorker {
    onmessage!: (event: MessageEvent) => void;
    constructor() { worker = this; }
    deliver(data: unknown) { this.onmessage(new MessageEvent("message", { data })); }
    postMessage(data: string | Uint8Array, transfer: ArrayBuffer[] = []) {
      sent.push(structuredClone(data, { transfer }));
    }
    terminate() { stopped++; }
  }
  const original = globalThis.Worker;
  try {
    Object.assign(globalThis, { Worker: MockWorker });
    const opening = openSocket("test", true);
    worker.deliver(WebSocket.OPEN);
    const { ws, worker: active } = await opening;
    expect(active).toBe(true);
    const controls: string[] = [];
    ws.onmessage = e => controls.push(e.data);
    const p = new FramePacket();
    p.pixels(65536, true).fill(57);
    const full = p.finish();
    ws.send(full);
    expect(full.length).toBe(65536 + H);
    const first = sent[0] as Uint8Array;
    expect(first.byteLength).toBe(full.length);
    expect(first.buffer.byteLength).toBe(full.length);
    expect(first[H]).toBe(57);
    worker.deliver(first.buffer);
    p.pixels(65536, true).fill(57);
    const delta = p.finish();
    ws.send(delta);
    const next = sent[1] as Uint8Array;
    expect(next.byteLength).toBe(H + 512);
    expect(next.buffer.byteLength).toBe(full.length);
    expect(next).toEqual(delta);
    ws.send("hello");
    expect(sent[2]).toBe("hello");
    if (!("acquire" in ws)) throw new Error("expected worker buffer pool");
    worker.deliver(next.buffer);
    const readback = ws.acquire(full.byteLength);
    readback.fill(43);
    ws.send(readback);
    expect(readback.byteLength).toBe(0);
    expect((sent[3] as Uint8Array)[H]).toBe(43);
    worker.deliver('{"t":"credit"}');
    expect(controls).toEqual(['{"t":"credit"}']);
    worker.deliver(WebSocket.CLOSED);
    expect(ws.readyState).toBe(WebSocket.CLOSED);
    ws.close();
    expect(stopped).toBe(1);
  } finally { Object.assign(globalThis, { Worker: original }); }
});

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

test("dense worker readbacks transfer ownership, then sparse deltas resume on a fresh base", () => {
  const p = new FramePacket(), d = new FrameDecoder();
  const bytes = new Uint8Array(65536);
  let leased: Uint8Array<ArrayBuffer> | undefined;
  const acquire = (size: number) => leased = new Uint8Array(size);
  let gen = 1, id = 0;
  function check(direct: boolean, delta: boolean, enabled = true) {
    leased = undefined;
    p.pixels(bytes.length, enabled, acquire).set(bytes);
    const msg = p.finish();
    expect(msg === leased).toBe(direct);
    expect(msg.byteLength < bytes.length + H).toBe(delta);
    writeFrameHeader(new DataView(msg.buffer, msg.byteOffset, H), {
      format: FORMAT_OCTANT_CELLS, generation: gen, frameId: ++id, delta, width: bytes.length / 4, height: 1,
      stride: bytes.length, inputSeq: 0, captureTime: 0, renderMs: 0, readbackMs: 0,
    });
    const wire = direct ? structuredClone(msg, { transfer: [msg.buffer] }) : msg.slice();
    if (direct) expect(msg.byteLength).toBe(0);
    const decoded = d.decode(wire, readFrameHeader(wire));
    expect(Buffer.compare(decoded.subarray(H), bytes)).toBe(0);
  }
  check(false, false);
  bytes.fill(199); check(false, false);
  for (let i = 0; i < 8; i++) { bytes.fill(i); check(true, false); }
  check(false, false);
  bytes[70] ^= 36; check(false, true);
  bytes.fill(221); check(false, false);
  gen++; p.reset(); d.reset();
  check(false, false);
  check(true, false, false);
  check(false, false);
  check(false, true);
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
