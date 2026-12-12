// The single-file 3d-scene build has its own Three.js and all assets inline.
// Serve an instrumented copy in memory. Never expose the source directory.
import fs from "node:fs";
import path from "node:path";

export function riverPath(file?: string) {
  const resolved = file === undefined ? path.resolve(import.meta.dir, "../examples/river/index.html") : path.resolve(file);
  if (!/\.html?$/i.test(resolved) || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile())
    throw new Error("Expected a River HTML build at " + resolved + ". Use --html PATH to select another build.");
  return resolved;
}

// The forest layout is specific to the bundled build. Keep external games
// on their own implementation and record the choice with the scene parameters.
export function riverParams(params: Record<string, string>, customFile?: string): Record<string, string> {
  const treeLod = params.treeLod ?? (customFile === undefined ? "blend" : "original");
  if (treeLod !== "blend" && treeLod !== "original") throw new Error("river treeLod must be blend or original");
  return { ...params, treeLod };
}

export function riverSource(file: string) {
  const source = fs.readFileSync(file, "utf8");
  if (!/<head\b[^>]*>/i.test(source) || !source.includes("window.__app") || !source.includes("setQuality"))
    throw new Error("Expected a 3d-scene single-file build with window.__app and setQuality");
  return source;
}

export function riverPage(file: string) {
  const source = riverSource(file);
  return {
    sha256: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
    html: source.replace(/<head\b[^>]*>/i, '$&<script src="/app.js"></script>'),
  };
}

// The adapter loads the SDK once the game's own Three namespace is ready.
// Mixing renderer resources from different copies can collide on internal IDs.
export const gameThree: Bun.BunPlugin = {
  name: "3d-scene-three",
  setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: "three", namespace: "river" }));
    build.onLoad({ filter: /^three$/, namespace: "river" }, () => ({
      contents: "module.exports = window.__app.THREE;", loader: "js",
    }));
  },
};
