import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function median(samples: number[]): number {
  if (!samples.length || samples.some(v => !Number.isFinite(v))) throw new Error("invalid samples");
  const s = [...samples].sort((a, b) => a - b);
  return (s[Math.floor(s.length / 2)] + s[Math.floor((s.length - 1) / 2)]) / 2;
}

export function streamDigest(parts: Uint8Array[]): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
}

/** Build once per comparison, before timing or starting any browser. */
export function buildBenchmarkScene(scene: string) {
  const root = path.resolve(import.meta.dir, "..");
  const build = Bun.spawnSync([process.execPath, "build", "examples/" + scene + "/main.ts",
    "--target=browser", "--sourcemap=inline"], { cwd: root, timeout: 30_000, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0 || !build.stdout.length)
    throw new Error("benchmark bundle failed: " + (build.stderr.toString() || build.signalCode));
  const hash = streamDigest([build.stdout]);
  const dir = path.join(root, ".cache/bench");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, hash + ".js");
  if (!fs.existsSync(file)) {
    const tmp = file + "." + process.pid;
    fs.writeFileSync(tmp, build.stdout);
    fs.renameSync(tmp, file);
  }
  return hash;
}

// Diagnostics only. Leave the measurement and fan / power policy untouched.
export function hostLoad() {
  const load1 = os.loadavg()[0];
  const read = (file: string) => {
    try { return fs.readFileSync(file, "utf8").trim(); } catch { return undefined; }
  };
  let packageC, core0ThrottleCount, acOnline;
  if (process.platform === "linux") {
    try {
      const ps = "/sys/class/power_supply";
      const mains = fs.readdirSync(ps).filter(n => read(path.join(ps, n, "type")) === "Mains")
        .map(n => read(path.join(ps, n, "online"))).filter(s => s === "1" || s === "0");
      if (mains.length) acOnline = mains.includes("1");
    } catch { /* not every machine reports its power source */ }
    const dir = "/sys/class/thermal";
    try {
      const zone = fs.readdirSync(dir).find(z => z.startsWith("thermal_zone") && read(dir + "/" + z + "/type") === "x86_pkg_temp");
      const temp = zone && read(dir + "/" + zone + "/temp");
      if (temp) packageC = Number(temp) / 1000;
    } catch { /* unavailable on some machines */ }
    const count = read("/sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_count");
    if (count) core0ThrottleCount = Number(count);
  }
  return { load1, packageC, core0ThrottleCount, acOnline };
}

export function metadata() {
  const git = (args: string[]) => spawnSync("git", args, { cwd: import.meta.dir, encoding: "utf8" }).stdout?.trim();
  return { date: new Date().toISOString(), commit: git(["rev-parse", "HEAD"]), dirty: !!git(["status", "--porcelain"]),
    platform: process.platform, kernel: os.release(), arch: process.arch, cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length, bun: Bun.version, display: process.env.TT_BENCH_DISPLAY ?? "unspecified" };
}

export interface Replay {
  grid: string;
  glyphs: string;
  colors: string;
  results: { name: string; streamSha256: string; frames: number; samplesMs: number[] }[];
}

/** Byte-matched replays can compare transport, even where a font cannot draw the requested glyph. */
export function checkReplay(data: Replay, reference: Replay | undefined, grid: string, glyphs: string, repeat: number) {
  if (data.grid !== grid || data.glyphs !== glyphs || data.colors !== "truecolor" || data.results.length !== 2)
    throw new Error("grid, tier or camera count mismatch");
  data.results.forEach((r, i) => {
    if (r.frames !== 60 || !/^[a-f0-9]{64}$/.test(r.streamSha256) || r.samplesMs.length !== repeat ||
        r.samplesMs.some(v => !Number.isFinite(v) || v <= 0)) throw new Error("incomplete replay");
    const ref = reference?.results[i];
    if (ref && (ref.name !== r.name || ref.streamSha256 !== r.streamSha256))
      throw new Error("mismatched ANSI stream for " + r.name);
  });
}

/** Rasterminal's printed fps excludes block encoding. Only its full loop includes both stages. */
export function parseRasterminal(log: string, raster: string, frames: number) {
  const headings = [...log.matchAll(/^\s*bench:\s+(\d+) frames\s+(\d+x\d+) px/gm)];
  const total = /total\s+([\d.]+) ms \(render and present\)\s+(\d+) frames including warmup/.exec(log);
  const modes = [...log.matchAll(/^\s*present\s+\(([^)]*)\):/gm)];
  const measured = frames - Math.min(30, Math.floor(frames / 5));
  if (headings.length !== 1 || +headings[0][1] !== measured || headings[0][2] !== raster ||
      !total || modes.length !== 1 || modes[0][1] !== "blocks" ||
      !(Number(/^\s*bytes\s+median\s+([\d.]+) KB/m.exec(log)?.[1]) > 0) ||
      !/^\s*encode\s+median\s+[\d.]+ ms/m.test(log) || +total[2] !== frames || !(+total[1] > 0))
    throw new Error("expected a full Rasterminal blocks report at " + raster + "\n" + log.slice(-900));
  return +total[1];
}
