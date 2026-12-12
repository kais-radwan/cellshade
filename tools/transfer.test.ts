import { expect, test } from "bun:test";
import { FrameDecoder } from "../src/frameDecoder";
import { FORMAT_OCTANT_CELLS, FRAME_HEADER_BYTES as H, readFrameHeader, writeFrameHeader } from "../src/protocol";
import { ChangedTiles, type ReadPlan, type Region } from "../src/sdk/changes";
import { AdaptiveCredits } from "../src/sdk/credits";
import { FramePacket } from "../src/sdk/packet";

test("worker packing preserves header, raw lease and exact cells through cooldown and resize", () => {
  const encoder = new FramePacket(), decoder = new FrameDecoder();
  let id = 0, generation = 1;
  const raw = new Uint8Array(65536 + 8);
  function check(flags: number, residuals = true) {
    const frame = new Uint8Array(raw.length + H);
    frame.set(raw, H);
    const header = { format: FORMAT_OCTANT_CELLS, generation, frameId: ++id, width: raw.length / 4, height: 1,
      stride: raw.length, inputSeq: id, captureTime: 100.25, renderMs: 9, readbackMs: 16 };
    writeFrameHeader(new DataView(frame.buffer), header);
    const result = encoder.packReadback(frame, residuals);
    expect(result[6]).toBe(flags);
    expect(frame[6]).toBe(0);
    expect(result === frame).toBe(!flags);
    const wire = result.slice();
    structuredClone(frame, { transfer: [frame.buffer] });
    const parsed = readFrameHeader(wire);
    expect(parsed).toMatchObject(header);
    expect(Buffer.compare(decoder.decode(wire, parsed).subarray(H), raw)).toBe(0);
  }
  check(0);
  raw[37] = 39;
  check(3);
  raw[raw.length - 1]++;
  check(1, false);
  raw.fill(210);
  check(0);
  for (let i = 0; i < 8; i++) check(0);
  check(0);
  check(3);
  generation++;
  encoder.reset();
  check(0);
  check(3);
  const small = new Uint8Array(H + 8);
  expect(encoder.packReadback(small, true)).toBe(small);
});

test("adaptive credits hold only overlapping work and never wait on an empty queue", () => {
  const c = new AdaptiveCredits();
  c.complete(80, 100, 1);
  expect(c.holding).toBe(false);
  for (let t = 110; t <= 300; t += 10) c.complete(t - 19, t, 1);
  expect(c.holding).toBe(true);
  expect(c.release(302)).toBe(false);
  expect(c.release(304)).toBe(true);
  expect(c.release(305)).toBe(false);
  c.complete(291, 310, 0);
  expect(c.holding).toBe(false);
  for (let t = 320; t <= 500; t += 10) c.complete(t - 8, t, 1);
  expect(c.holding).toBe(false);
});

test("tile predictions handle missed motion, partial edges, still frames and invalidation", () => {
  const w = 114, h = 35;
  const diff = new ChangedTiles(w, h);
  const output = new Uint8Array(w * h * 4);
  const expected = output.slice();
  function clear() {
    for (let i = 0; i < diff.mask.length; i += 4) diff.mask.set([0, 255, 0, 255], i);
  }
  function read(r: Region) {
    const packed = new Uint8Array(r.w * r.h * 4);
    for (let i = 0; i < r.h; i++) {
      const start = ((r.y + i) * w + r.x) * 4;
      packed.set(expected.subarray(start, start + r.w * 4), i * r.w * 4);
    }
    diff.read({ getBufferSubData(_target: number, offset: number, dst: Uint8Array, pos = 0, size = dst.length) {
      expect(size).toBe(packed.length);
      dst.set(packed, pos);
    } } as unknown as WebGL2RenderingContext, r.w ? [r] : [], output);
    expect(output).toEqual(expected);
  }
  expected.fill(43);
  clear();
  expect(diff.covers([diff.full])).toBe(true);
  read(diff.full);
  const still = diff.plan()!;
  expect(still).toEqual([]);
  expect(diff.covers(still)).toBe(true);
  read({ x: 0, y: 0, w: 0, h: 0 });
  diff.mask[diff.mask.length - 4] = 255;
  expected[expected.length - 1] ^= 1;
  expect(diff.covers(still)).toBe(false);
  read(diff.full);
  const edge = diff.plan()!;
  expect(edge[0]).toEqual({ x: 96, y: 24, w: 18, h: 11 });
  expected[expected.length - 8] ^= 1;
  expect(diff.covers(edge)).toBe(true);
  read(edge[0]);
  diff.invalidate();
  expect(diff.covers(edge)).toBe(false);
  clear();
  diff.mask.fill(0, 0, 4);
  expect(diff.covers(still)).toBe(false);
});

test("partial PBO reads restore both WASM slots through a transferable interval", () => {
  const width = 128, height = 128;
  const diff = new ChangedTiles(width, height);
  const src = new Uint8Array(width * height * 4);
  const buffers = [src.slice(), src.slice()];
  const empty = { x: 0, y: 0, w: 0, h: 0 };
  let index = 0;
  function update(r: Region, alternating = true) {
    index++;
    const packed = new Uint8Array(4 * r.w * r.h);
    for (let y = 0; y < r.h; y++) {
      const offset = ((r.y + y) * width + r.x) * 4;
      src.fill(index, offset, offset + r.w * 4);
      packed.set(src.subarray(offset, offset + r.w * 4), y * r.w * 4);
    }
    const pixels = alternating ? buffers[index % 2] : new Uint8Array(src.length);
    diff.read({ getBufferSubData(_target: number, offset: number, dst: Uint8Array, pos = 0, size = dst.length) {
      expect(size).toBe(packed.length);
      dst.set(packed, pos);
    } } as unknown as WebGL2RenderingContext, r.w ? [r] : [], pixels, alternating);
    expect(Buffer.compare(src, pixels)).toBe(0);
    if (!alternating) structuredClone(pixels, { transfer: [pixels.buffer] });
  }
  update(diff.full);
  const top = { x: 0, y: 8, w: width, h: 16 };
  const bottom = { x: 16, y: 112, w: 32, h: 8 };
  update(top);
  update(bottom);
  update(empty);
  update(empty);
  update(top, false);
  update(bottom, false);
  update(empty);
  update(bottom);
  update(top);
  update(diff.full);
  update(empty);
});

// Model the GPU's PBO prefix and tightly packed pixel ranges. Use a grid
// that ends mid-tile in both directions and compare every reconstructed byte.
test("automatic reads pack distant updates into a single copy and retry uncovered changes", () => {
  const w = 334, h = 95, diff = new ChangedTiles(w, h, true);
  const src = new Uint8Array(w * h * 4).fill(11);
  const slots = [src.slice().fill(0), src.slice().fill(0)];
  let frame = 0;

  function capture(plan: ReadPlan, edits: [number, number][], miss = false) {
    const data = new Uint8Array(src.length + diff.mask.length);
    for (let i = 0; i < diff.mask.length; i += 4) data.set([0, 255, 0, 255], i);
    for (const [x, y] of edits) {
      const tile = Math.floor(y / 8) * diff.cols + Math.floor(x / 16);
      data.set([255, 0, 0, 255], tile * 4);
      src[(y * w + x) * 4 + 3]++;
    }
    let bytes = diff.mask.length;
    for (const r of plan) {
      for (let y = r.y; y < r.y + r.h; y++) {
        const start = 4 * (y * w + r.x);
        data.set(src.subarray(start, start + 4 * r.w), bytes);
        bytes += 4 * r.w;
      }
    }
    let copies = 0;
    const gl = { getBufferSubData(_target: number, off: number, dst: Uint8Array, pos = 0, n = dst.length) {
      copies++;
      expect(off + n).toBeLessThanOrEqual(bytes);
      dst.set(data.subarray(off, off + n), pos);
    } } as unknown as WebGL2RenderingContext;
    const ok = diff.check(gl, plan, bytes);
    expect(ok).toBe(!miss);
    if (!ok) { data.set(src); bytes = src.length; }
    const pixels = slots[frame++ % 2];
    diff.read(gl, ok ? plan : null, pixels, true);
    expect(Buffer.compare(pixels, src)).toBe(0);
    expect(copies).toBe(ok && bytes < data.length ? 1 : 2);
  }

  expect(diff.plan()).toBeNull();
  const full = diff.plan()!;
  capture(full, [[1, 3], [w - 1, 1]]);
  const separated = diff.plan()!;
  expect(separated).toEqual([{ x: 0, y: 0, w: 32, h: 16 }, { x: 304, y: 0, w: 30, h: 16 }]);
  capture(separated, [[3, 4], [w - 2, 9]]);
  capture(separated, [[3, 4], [160, 1]], true); // in the gap
  capture(diff.plan()!, [[1, 3], [1, h - 1]], true); // jump to another row
  const vertical = diff.plan()!;
  expect(vertical).toEqual([{ x: 0, y: 0, w: 32, h: 16 }, { x: 0, y: 80, w: 32, h: 15 }]);
  capture(vertical, [[1, 1], [7, h - 1]]);
  capture(vertical, []);
  expect(diff.plan()).toEqual([]);
  capture([], []);
  capture([], [[5, 2]], true);
  diff.invalidate();
  capture(separated, [[1, 0]], true); // queued before the base was lost
});

test("dense motion pauses masks and resumes with a full probe despite a queued second mask", () => {
  const diff = new ChangedTiles(320, 128, true);
  diff.plan();
  const first = diff.plan()!, queued = diff.plan()!;
  diff.mask.fill(0);
  expect(diff.covers(first)).toBe(true);
  for (let i = 0; i < diff.mask.length; i += 4) diff.mask.set([0, 255, 0, 255], i);
  expect(diff.covers(queued)).toBe(true);
  for (let i = 0; i < 32; i++) expect(diff.plan()).toBeNull();
  const probe = diff.plan()!;
  expect(probe).toEqual([diff.full]);
  expect(diff.covers(probe)).toBe(true);
  expect(diff.plan()).toEqual([]);
});

test("three unpredictable jumps pause sparse reads, one jump leaves detection active", () => {
  const diff = new ChangedTiles(320, 128, true);
  diff.plan();
  const probe = diff.plan()!;
  const change = (tile: number) => {
    for (let i = 0; i < diff.mask.length; i += 4) diff.mask.set([0, 255, 0, 255], i);
    diff.mask.set([255, 0, 0, 255], tile * 4);
  };
  change(0);
  expect(diff.covers(probe)).toBe(true);
  // A failed prediction is followed by a full retry before the next check.
  const gl = { getBufferSubData() {} } as unknown as WebGL2RenderingContext;
  const pixels = new Uint8Array(320 * 128 * 4);
  diff.read(gl, probe, pixels);
  for (const tile of [18, 0, 18]) {
    const plan = diff.plan()!;
    expect(plan).not.toBeNull();
    change(tile);
    expect(diff.covers(plan)).toBe(false);
    diff.read(gl, null, pixels);
  }
  expect(diff.plan()).toBeNull();
  diff.invalidate();
  expect(diff.plan()).toEqual([diff.full]);
});
