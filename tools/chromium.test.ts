import { expect, test } from "bun:test";
import { chromiumFlags } from "../src/host";
import { browserTiming, checkFast, comparePair, summarizePairs, type FastSample } from "./chromium-bench";

const cfg = { width: 1920, height: 1064, warmupMs: 500, durationMs: 1000, html: false, params: {} };
const hash = "a".repeat(64);
const gl = "ANGLE (GPU, Vulkan)", userAgent = "HeadlessChrome";
const browser = { gl, userAgent, width: 1920, height: 1064, stamps: [12, 262, 512, 762, 1012], drainMs: 2 };
const fast: FastSample = {
  gl, grid: "960x266", capture: "1920x1064", backend: "octant (GPU Oklab fit, dots grid, 2x4 px/cell)", sink: false,
  display: { terminal: "fast", color: "truecolor", glyphs: "octant" },
  workload: { userAgent, bundleSha256: hash, nativeEncoder: "native", fixedDt: 0, warmupFrames: 2, measuredMs: 1000, fpsCap: 120 },
  frames: { received: 7, emitted: 6, droppedNewestWins: 1, staleGeneration: 0 },
  transport: { frameWorker: true },
  emittedFps: 3, ms: { captureToTerminal: { p50: 350, p95: 450 }, frameInterval: { p50: 333, p95: 400 } },
  pacing: { enabled: false }, tolerance: { p99: 0 }, errors: [],
};

test("direct Chromium and Fast use the same benchmark flags without altering normal sessions", () => {
  const flags = chromiumFlags("vulkan", "test", true);
  expect(flags).toContain("--use-angle=vulkan");
  expect(flags).toContain("--disable-frame-rate-limit");
  expect(flags).toContain("--force-device-scale-factor=1");
  expect(chromiumFlags("vulkan", "test")).not.toContain("--disable-frame-rate-limit");
});

test("paired loss uses Chromium as denominator, counts intervals and retains signed variation", () => {
  const a = comparePair(browser, fast, cfg, hash);
  expect(a).toMatchObject({ browser: { frames: 5, fps: 4, intervalMs: 250, p95: 250 }, fast: { frames: 4, fps: 3 },
    dropped: 1, fpsGap: 1, retentionPct: 75, lossPct: 25, nearCap: false });
  expect(a.fast.intervalMs).toBeCloseTo(1000 / 3);
  expect(a.intervalGapMs).toBeCloseTo(1000 / 3 - 250);
  const b = comparePair({ ...browser, stamps: [0, 500, 1000] },
    { ...fast, ms: { ...fast.ms, captureToTerminal: { p50: 300, p95: 370 } } }, cfg, hash);
  expect(b.lossPct).toBe(-50);
  expect(b.retentionPct).toBe(150);
  const summary = summarizePairs([a, b]);
  expect(summary).toMatchObject({ pairs: 2, captureP50Ms: 325, captureP95Ms: 410, dropped: 2, retentionPct: 112.5, lossPct: -12.5, lossRangePct: [-50, 25],
    intervalGapRangeMs: [b.intervalGapMs, a.intervalGapMs], chromiumIntervalMs: 375 });
  expect(summary.intervalGapMs).toBeCloseTo(1000 / 3 - 375);
  expect(comparePair(browser, { ...fast, workload: { ...fast.workload, fpsCap: 3 } }, cfg, hash).nearCap).toBe(true);
});

test("paired metrics use measured spans before rounding and before taking medians", () => {
  const sample = { ...fast, emittedFps: 2.99, workload: { ...fast.workload, measuredMs: 1003 } };
  const pair = comparePair(browser, sample, cfg, hash);
  expect(pair.fast.intervalMs).toBeCloseTo(1003 / 3, 8);
  expect(pair.intervalGapMs).toBeCloseTo(1003 / 3 - 250, 8);
  expect(pair.retentionPct).toBeCloseTo(100 * 750 / 1003, 8);
  const slow = comparePair({ ...browser, stamps: [0, 500, 1000] }, sample, cfg, hash);
  const slower = comparePair({ ...browser, stamps: [0, 600, 1200] },
    { ...fast, emittedFps: 1.5, workload: { ...fast.workload, measuredMs: 2000 } }, cfg, hash);
  const summary = summarizePairs([pair, slow, slower]);
  expect(summary.intervalGapMs).toBe(slower.intervalGapMs);
  expect(summary.retentionPct).toBe(slower.retentionPct);
});

test("an explicit worker benchmark cannot silently measure the direct fallback", () => {
  const direct = { ...fast, transport: { frameWorker: false } };
  expect(() => checkFast(direct, cfg, hash)).not.toThrow();
  expect(() => checkFast(direct, { ...cfg, params: { frameWorker: "1" } }, hash)).toThrow(/worker/);
  const auto = { ...cfg, params: { gpuDiff: "auto" } };
  expect(() => checkFast(fast, auto, hash)).toThrow(/unavailable/);
  const probed = { ...fast, transport: { ...fast.transport, gpuDiffFrames: 1 } };
  expect(() => checkFast(probed, auto, hash)).not.toThrow();
  expect(() => checkFast(probed, { ...cfg, params: { gpuDiff: "1" } }, hash)).toThrow(/unavailable/);
  for (const key of ["workerPack", "adaptiveCredits", "gpuDiff"]) {
    const params = { [key]: "1" };
    expect(() => checkFast(fast, { ...cfg, params }, hash)).toThrow(/unavailable/);
    const transport = { frameWorker: true, workerPack: true, adaptiveCredits: true, gpuDiffFrames: fast.frames.received };
    expect(() => checkFast({ ...fast, transport }, { ...cfg, params }, hash)).not.toThrow();
  }
});

test("incomplete, stalled, or mismatched Chromium runs cannot produce a score", () => {
  for (const change of [{ width: 1280 }, { height: 1080 }, { stamps: [0, 500] }, { stamps: [0, 1, 999] },
    { stamps: [0, 1000, 900] }, { stamps: [0, NaN, 1200] }, { drainMs: -1 }])
    expect(() => browserTiming({ ...browser, ...change }, cfg)).toThrow();
  for (const change of [{ gl: "different" }, { userAgent: "different" }])
    expect(() => comparePair({ ...browser, ...change }, fast, cfg, hash)).toThrow();
  expect(() => comparePair({ ...browser, gl: "SwiftShader" }, { ...fast, gl: "SwiftShader" }, cfg, hash)).toThrow();
});

test("Fast must write the same full-quality scene in real time", () => {
  const w = fast.workload;
  for (const change of [{ sink: true }, { grid: "480x133" }, { capture: "1280x708" }, { backend: "half-block" },
    { emittedFps: 3.2 }, { frames: { ...fast.frames, received: 8 } },
    { display: { ...fast.display, color: "256" } }, { display: { ...fast.display, glyphs: "halfblock" } },
    { pacing: { enabled: true } }, { tolerance: { p99: 1 } }, { errors: ["timeout"] },
    ...[{ fixedDt: 1 / 60 }, { measuredMs: 998 }, { warmupFrames: 6 }, { bundleSha256: "other" }]
      .map(workload => ({ workload: { ...w, ...workload } }))])
    expect(() => checkFast({ ...fast, ...change }, cfg, hash)).toThrow();
  expect(() => checkFast(fast, { ...cfg, html: true }, hash)).toThrow();
  expect(() => checkFast({ ...fast, workload: { ...w, htmlSha256: hash } }, { ...cfg, html: true }, hash)).not.toThrow();
});
