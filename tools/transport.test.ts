import { expect, test } from "bun:test";
import { FrameDecoder } from "../src/frameDecoder";
import { PageHost } from "../src/host";
import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as H, readFrameHeader, writeFrameHeader } from "../src/protocol";
import { FramePacket } from "../src/sdk/packet";
import { openSocket } from "../src/sdk/socket";

test("ordinary scene hosts serve the frame worker only with the session token", async () => {
  const host = new PageHost("examples/world/main.ts", {
    onHello() {}, onFrame() {}, onClose() {}, onError() {},
  }, "/dev/null");
  try {
    await host.start();
    const url = new URL("/frame-worker.js", host.url);
    expect((await fetch(url)).status).toBe(403);
    url.searchParams.set("token", host.token);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("content-security-policy")).toContain("connect-src ws://" + url.host);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'wasm-unsafe-eval'");
    const script = await response.text();
    expect(script).toContain("new WebSocket");
    expect(script).toContain("WebAssembly.Module");
  } finally { await host.stop(); }
});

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

function message(packet: FramePacket, bytes: Uint8Array, id: number, gen = 1, enabled = true, residuals = false) {
  packet.pixels(bytes.length, enabled).set(bytes);
  const msg = packet.finish(residuals);
  writeFrameHeader(new DataView(msg.buffer, msg.byteOffset, H), {
    format: FORMAT_OCTANT_CELLS, generation: gen, frameId: id, delta: msg.length < bytes.length + H, residuals: packet.residuals,
    width: bytes.length / 4, height: 1, stride: bytes.length, inputSeq: 0, captureTime: 0, renderMs: 0, readbackMs: 0,
  });
  // Copy like WebSocket.send, but deliberately offset the receiver's view.
  const copy = new Uint8Array(msg.length + 1).subarray(1);
  copy.set(msg);
  return copy;
}

test("residual packets round-trip all 256 tag groups, carries, literal tails and format changes", () => {
  const p = new FramePacket(), d = new FrameDecoder();
  const px = new Uint8Array(65536 + 31 * 8);
  const cells = new BigUint64Array(px.buffer);
  const sizes = [0, 2, 3, 7];
  let id = 0;
  function check(flag: number, allow = true) {
    const msg = message(p, px, ++id, 1, true, allow);
    expect(msg[6]).toBe(flag);
    const expanded = d.decode(msg, readFrameHeader(msg));
    expect(readFrameHeader(expanded).delta).toBe(false);
    expect(Buffer.compare(expanded.subarray(H), px)).toBe(0);
    return msg;
  }
  for (let i = 0; i < cells.length; i++) cells[i] = 0x00708070ffffffffn - BigInt(i);
  check(0);
  // Exact endpoints of the shared red delta and the two differences.
  const rgb = (r: number, dg: number, db: number) =>
    BigInt(r + (r + dg) * 256 + (r + db) * 65536) * 0x100000001n;
  for (const deltas of [
    [0n, rgb(7, 1, -2), rgb(7, 7, -8), rgb(8, 0, 0)],
    [0n, rgb(-8, -2, 1), rgb(-8, -8, 7), rgb(-9, 0, 0)],
    [0n, -1n, rgb(0, -3, 2), 0x0001f905fffefd03n],
  ]) {
    for (let i = 0; i < 8192; i++) cells[i] += deltas[((i >> 2) >> (2 * (i & 3))) & 3];
    px[px.length - 1]++;
    const msg = check(3);
    expect(msg[H]).toBe(7);
    let pos = H + 1;
    for (let group = 0; group < 2048; group++) {
      const tags = msg[pos++];
      if (tags !== (group & 255)) throw Error("unexpected cell encoding at group " + group);
      if (!tags) expect(msg[pos++]).toBe(0); // a single unchanged group
      for (let j = 0; j < 4; j++) pos += sizes[(tags >> (2 * j)) & 3];
    }
    expect(msg.length - pos).toBe(31 * 8);
    const identical = check(3);
    expect(identical.length).toBe(H + 1 + 8 * 2 + 31 * 8);
    for (let i = H + 1; i < H + 17; i += 2) expect(identical[i + 1]).toBe(255);
    px[0] ^= 43;
    check(3);
  }
  for (let i = 0; i < 8192; i += 4) cells[i] += 1n;
  check(1, false); // peers that only negotiated the old encoding
  px[7] = 1; // extended glyph indices cannot be truncated to a single byte
  expect(check(3)[H]).toBe(8);
  px.fill(0xab);
  check(0);
  p.reset();
  check(0);
});

test("bad residual lengths invalidate the chain, including a truncated last group", () => {
  const p = new FramePacket(), px = new Uint8Array(65536);
  const first = message(p, px, 1);
  for (let i = 0; i < px.length; i += 8) px[i] = 3;
  const diff = message(p, px, 2, 1, true, true);
  expect(diff[6]).toBe(3);
  const badTags = diff.slice();
  badTags[badTags.length - 13] = 255; // four literals in place of four three-byte payloads
  const extra = new Uint8Array(diff.length + 1);
  extra.set(diff);
  const invalidWidth = diff.slice();
  invalidWidth[H] = 9;
  const runOverrun = diff.slice();
  runOverrun[runOverrun.length - 13] = 0;
  runOverrun[runOverrun.length - 12] = 1;
  for (const bad of [diff.slice(0, -1), extra, badTags, invalidWidth, runOverrun]) {
    const d = new FrameDecoder();
    d.decode(first, readFrameHeader(first));
    expect(() => d.decode(bad, readFrameHeader(bad))).toThrow("length");
    expect(() => d.decode(diff, readFrameHeader(diff))).toThrow("base");
    d.decode(first, readFrameHeader(first));
    expect(Buffer.compare(d.decode(diff, readFrameHeader(diff)).subarray(H), px)).toBe(0);
  }
  expect(() => readFrameHeader(diff.subarray(0, H + 16))).toThrow("length");
  diff[5] = 1;
  expect(() => readFrameHeader(diff)).toThrow("encoding");
});

test("a cheaper pair mask can interrupt a sequence of residual packets", () => {
  const p = new FramePacket(), d = new FrameDecoder(), px = new Uint8Array(65536);
  let frame = 0;
  function check(flags: number) {
    const msg = message(p, px, ++frame, 1, true, true);
    expect(msg[6]).toBe(flags);
    expect(Buffer.compare(d.decode(msg, readFrameHeader(msg)).subarray(H), px)).toBe(0);
  }
  check(0);
  for (let i = 0; i < px.length; i += 8) px[i] = 1;
  check(3);
  // Every group changes exactly one pair to two eight-byte literals.
  // One mask per 32 cells now costs less than one tag per four.
  for (let i = 0; i < px.length; i += 32) px.fill(0xab, i, i + 16);
  check(1);
  for (let i = 0; i < px.length; i += 8) px[i]++;
  check(3);
});

test("octant deltas survive resizes and arbitrary changes without growing the pair stream", () => {
  const p = new FramePacket(), pairs = new FramePacket(), d = new FrameDecoder();
  let seed = 0x31415926, generation = 0;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
  for (const size of [65536, 131064, 65544, 262136, 65528]) {
    generation++;
    p.reset(); pairs.reset(); d.reset();
    expect(d.prepareResiduals(size)).toBe(size >= 65536);
    const px = new Uint8Array(size);
    let residuals = 0;
    for (let frame = 0; frame < 9; frame++) {
      for (let i = 0; i < size; i += 8) {
        if (frame === 0 || frame === 6 || random() < 32) {
          for (let j = 0; j < 7; j++) px[i + j] = random();
        } else if (frame % 3 !== 1) {
          for (const k of [i, i + 4]) {
            const shift = (random() & 15) - 8;
            px[k] += shift;
            px[k + 1] += shift + (random() & 3) - 2;
            px[k + 2] += shift + (random() & 15) - 8;
          }
        }
      }
      const msg = message(p, px, frame, generation, true, true);
      const old = message(pairs, px, frame, generation);
      const header = readFrameHeader(msg);
      if (header.residuals) residuals++;
      expect(msg.length).toBeLessThanOrEqual(old.length);
      expect(Buffer.compare(d.decode(msg, header).subarray(H), px)).toBe(0);
    }
    expect(residuals > 0).toBe(size >= 65536);
  }
});

test("disabling WebAssembly falls back to uncompressed frames without negotiating residuals", () => {
  const original = globalThis.WebAssembly;
  try {
    Object.assign(globalThis, { WebAssembly: undefined });
    const p = new FramePacket(), d = new FrameDecoder(), px = new Uint8Array(65536);
    expect(d.prepareResiduals(px.length)).toBe(false);
    for (let i = 0; i < 2; i++) {
      const msg = message(p, px, i, 1, true, true);
      expect(readFrameHeader(msg).delta).toBe(false);
      expect(msg.length).toBe(px.length + H);
    }
  } finally { Object.assign(globalThis, { WebAssembly: original }); }
});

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
