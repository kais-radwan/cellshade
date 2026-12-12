// Validation and paired statistics for the live Chromium comparison.
import { median } from "./bench-util";
import { softwareRenderer } from "../src/protocol";

export interface BrowserConfig {
  width: number; height: number; warmupMs: number; durationMs: number;
  html: boolean; params: Record<string, string>;
}

export interface BrowserSample {
  gl: string; userAgent: string; width: number; height: number;
  stamps: number[]; drainMs: number;
}

export interface FastSample {
  gl: string; grid: string; capture: string; backend: string; sink: boolean;
  display: { terminal: string; color: string; glyphs: string };
  workload: {
    userAgent: string; bundleSha256?: string; htmlSha256?: string; cpuPressurePercent?: number;
    nativeEncoder: string; fixedDt: number; warmupFrames: number; measuredMs: number; fpsCap: number;
  };
  frames: { received: number; emitted: number; droppedNewestWins: number; staleGeneration: number };
  transport: { frameWorker: boolean; workerPack?: boolean; adaptiveCredits?: boolean; gpuDiffFrames?: number; gpuBytesPerFrame?: number };
  emittedFps: number;
  ms: Record<"frameInterval" | "captureToTerminal", { p50: number; p95: number }>;
  pacing: { enabled: boolean };
  tolerance: { p99: number };
  errors: string[];
}

export function browserTiming(s: BrowserSample, cfg: BrowserConfig) {
  const t = s.stamps;
  if (!s.gl || !s.userAgent || s.width !== cfg.width || s.height !== cfg.height)
    throw new Error("Unexpected standalone renderer or raster");
  if (!Array.isArray(t) || t.length < 3 || t.some((v, i) => !Number.isFinite(v) || (i && v <= t[i - 1])) ||
      !Number.isFinite(s.drainMs) || s.drainMs < 0) throw new Error("Invalid standalone frame timings");
  const ms = t.at(-1)! - t[0];
  if (ms < cfg.durationMs) throw new Error("Incomplete Chromium benchmark");
  const intervals = t.slice(1).map((v, i) => v - t[i]).sort((a, b) => a - b);
  return { frames: t.length, ms, fps: 1000 * intervals.length / ms, intervalMs: ms / intervals.length,
    p50: intervals[Math.floor(intervals.length * 0.5)], p95: intervals[Math.floor(intervals.length * 0.95)] };
}

export function checkFast(f: FastSample, cfg: BrowserConfig, hash: string) {
  const w = f.workload;
  if (cfg.params.frameWorker === "1" && !f.transport.frameWorker)
    throw new Error("Requested frame worker unavailable in Fast comparison");
  if (cfg.params.workerPack === "1" && !f.transport.workerPack)
    throw new Error("Requested worker packing unavailable in Fast comparison");
  if (cfg.params.adaptiveCredits === "1" && !f.transport.adaptiveCredits)
    throw new Error("Requested adaptive credits unavailable in Fast comparison");
  if ((cfg.params.gpuDiff === "1" && f.transport.gpuDiffFrames !== f.frames.received) ||
      (cfg.params.gpuDiff === "auto" && !f.transport.gpuDiffFrames))
    throw new Error("Requested GPU change detection unavailable in Fast comparison");
  if (f.sink || f.display.terminal !== "fast" || f.display.color !== "truecolor" || f.display.glyphs !== "octant" ||
      f.pacing.enabled || f.tolerance.p99 !== 0 || w.fixedDt !== 0 || w.nativeEncoder !== "native" ||
      !f.backend.startsWith("octant (") || f.grid !== `${cfg.width / 2}x${cfg.height / 4}` ||
      f.capture !== `${cfg.width}x${cfg.height}` || (cfg.html ? w.htmlSha256 : w.bundleSha256) !== hash)
    throw new Error("Fast did not use the matched full-quality scene and grid");
  const frames = f.frames.emitted - w.warmupFrames;
  if (!w.userAgent || !f.gl || f.errors.length || f.frames.staleGeneration ||
      ![w.warmupFrames, frames, f.frames.droppedNewestWins].every(n => Number.isSafeInteger(n) && n >= 0) ||
      f.frames.received !== f.frames.emitted + f.frames.droppedNewestWins ||
      frames < 3 || !Number.isFinite(w.measuredMs) || w.measuredMs < cfg.durationMs ||
      Math.abs(f.emittedFps - 1000 * (frames - 1) / w.measuredMs) > 0.01 ||
      !(f.emittedFps > 0) || !Number.isFinite(f.emittedFps)) throw new Error("Incomplete Fast benchmark");
}

export function comparePair(b: BrowserSample, f: FastSample, cfg: BrowserConfig, hash: string) {
  const browser = browserTiming(b, cfg);
  checkFast(f, cfg, hash);
  if (b.gl !== f.gl || b.userAgent !== f.workload.userAgent) throw new Error("Chromium version or GPU renderer mismatch");
  if (softwareRenderer(b.gl)) throw new Error("Software renderer in hardware GPU comparison");
  const frames = f.frames.emitted - f.workload.warmupFrames;
  const ms = f.workload.measuredMs;
  // Session rounds emittedFps for display. Use the measured span for paired statistics.
  const fast = { frames, ms, fps: 1000 * (frames - 1) / ms, intervalMs: ms / (frames - 1),
    p50: f.ms.frameInterval.p50, p95: f.ms.frameInterval.p95, captureMs: f.ms.captureToTerminal };
  // Preserve signed results, including runs where Fast was faster.
  const retentionPct = 100 * (fast.fps / browser.fps);
  return { browser, fast, dropped: f.frames.droppedNewestWins, nearCap: fast.fps >= 0.95 * f.workload.fpsCap,
    intervalGapMs: fast.intervalMs - browser.intervalMs, retentionPct,
    fpsGap: browser.fps - fast.fps, lossPct: 100 - retentionPct };
}

export function summarizePairs(pairs: ReturnType<typeof comparePair>[]) {
  const loss = pairs.map(p => p.lossPct);
  const gaps = pairs.map(p => p.intervalGapMs);
  return {
    intervalGapMs: median(gaps), intervalGapRangeMs: [Math.min(...gaps), Math.max(...gaps)],
    retentionPct: median(pairs.map(p => p.retentionPct)),
    captureP50Ms: median(pairs.map(p => p.fast.captureMs.p50)),
    captureP95Ms: median(pairs.map(p => p.fast.captureMs.p95)),
    chromiumIntervalMs: median(pairs.map(p => p.browser.intervalMs)), fastIntervalMs: median(pairs.map(p => p.fast.intervalMs)),
    pairs: pairs.length, chromiumFps: median(pairs.map(p => p.browser.fps)), fastFps: median(pairs.map(p => p.fast.fps)),
    fpsGap: median(pairs.map(p => p.fpsGap)), lossPct: median(loss), lossRangePct: [Math.min(...loss), Math.max(...loss)],
    dropped: pairs.reduce((n, p) => n + p.dropped, 0),
    nearCap: pairs.some(p => p.nearCap),
  };
}
