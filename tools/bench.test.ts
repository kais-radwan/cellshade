import { expect, test } from "bun:test";
import { checkReplay, median, parseRasterminal, streamDigest } from "./bench-util";
import { stripWindowArgs } from "../src/termwin";

test("replay comparisons require the same grid, glyph tier, full paints, deltas and sample count", () => {
  const bytes = new TextEncoder();
  const digest = (paint: string) => streamDigest([bytes.encode(paint), bytes.encode("diff")]);
  const result = { name: "walk", streamSha256: digest("warmup"), frames: 60, samplesMs: [3, 1, 4, 2] };
  const ref = { grid: "160x40", glyphs: "octant", colors: "truecolor", results: [result, { ...result, name: "turn" }] };
  expect(median(result.samplesMs)).toBe(2.5);
  expect(median([1, 9, 2])).toBe(2);
  const check = (run: typeof ref) => checkReplay(run, ref, "160x40", "octant", 4);
  check(ref);
  for (const change of [{ grid: "80x40" }, { glyphs: "halfblock" }, { colors: "256" }, { results: [result] }])
    expect(() => check({ ...ref, ...change })).toThrow();
  for (const change of [{ streamSha256: digest("altered") }, { frames: 59 }, { name: "still" },
    { samplesMs: [1, 2] }, { samplesMs: [1, NaN, 2, 3] }])
    expect(() => check({ ...ref, results: [{ ...result, ...change }, ref.results[1]] })).toThrow();
});

test("Rasterminal parser requires text blocks and combined timings, rejecting Kitty, Sixel and partial runs", () => {
  const log = [
    "bench: 270 frames  320x160 px  threads=8  mode=Phong",
    "  median  1.00 ms   ~1000 fps",
    "  total   934 ms (render and present)  300 frames including warmup",
    "present (blocks):", "  encode  median 0.20 ms   p95 0.25 ms", "  bytes   median 94.08 KB",
  ].join("\n");
  const parse = (text: string) => parseRasterminal(text, "320x160", 300);
  expect(parse(log)).toBe(934);
  for (const mode of ["kitty", "sixel", "auto", ""])
    expect(() => parse(log.replace("blocks", mode))).toThrow();
  for (const other of [log + "\n  present (sixel):", log + "\n" + log, log.replace("270 frames", "120 frames"),
    log.replace("94.08 KB", "0.00 KB"), log.replace("320x160", "320x80"), log.replace("300 frames", "30 frames"),
    log.replace("(render and present)", ""), log.split("  encode")[0]]) expect(() => parse(other)).toThrow();
});

test("terminal relaunch preserves benchmark arguments and drops only the launcher options", () => {
  expect(stripWindowArgs(["bench", "--term", "kitty", "--font-size=3", "--windowed", "--frames", "60", "--grid", "320x80"]))
    .toEqual(["bench", "--frames", "60", "--grid", "320x80"]);
});

test("invalid benchmark lengths fail before Chromium starts", () => {
  for (const [args, expected] of [
    [["--frames", "0"], "--frames must be a positive integer"],
    [["--frames", "3.5"], "--frames must be a positive integer"],
    [["--seconds", "0"], "--seconds must be positive"],
    [["--frames", "2", "--seconds", "1"], "choose either --frames or --seconds"],
    [["--fps", "NaN"], "--fps must be positive"],
  ] as const) {
    const proc = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "bench", "--sink", ...args],
      { timeout: 5000, stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain(expected);
  }
});
