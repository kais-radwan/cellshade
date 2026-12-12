// Build only the native component in use. Atomic rename also covers concurrent
// sessions launching before the compiler cache has been populated.
import { suffix } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";

export function compileThreaded(source: string) {
  return compileLibrary(source, process.platform === "win32" ? [] : ["-pthread"], ["parallel.h"]);
}

export function compileLibrary(source: string, flags: string[] = [], headers: string[] = []) {
  const cache = path.resolve(import.meta.dir, "../.cache");
  const args = ["-O3", "-shared", "-fPIC"];
  const compiler = process.env.CC ?? "cc";
  const inputs = new Bun.CryptoHasher("sha256").update(fs.readFileSync(source));
  for (const file of headers) inputs.update(fs.readFileSync(path.join(import.meta.dir, file)));
  const hash = inputs
    .update(JSON.stringify([compiler, args, flags, process.platform, process.arch])).digest("hex").slice(0, 16);
  const lib = path.join(cache, `${path.basename(source, ".c")}-${hash}.${suffix}`);
  if (!fs.existsSync(lib)) {
    fs.mkdirSync(cache, { recursive: true });
    const tmp = `${lib}.${process.pid}.tmp`;
    const cc = Bun.spawnSync([compiler, ...args, "-o", tmp, source, ...flags], { stderr: "pipe" });
    if (cc.exitCode !== 0) throw new Error(`compiling ${source}: ${cc.stderr.toString().slice(0, 600)}`);
    fs.renameSync(tmp, lib);
  }
  return lib;
}
