// Local page host: bundles the Three.js app, serves it on loopback with a per-session token, and launches a
// hidden Chromium that runs it on the real GPU. The page connects back over a binary WebSocket.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { MAX_FRAME_PIXELS, FRAME_HEADER_BYTES, type HostToPage, type PageToHost } from "./protocol";
import { gameThree, riverPage } from "./river";

const ROOT = path.resolve(import.meta.dir, "..");
const STATIC: [string, string][] = [
  ["/assets/", path.join(ROOT, ".eval/assets")],
  ["/draco/", path.join(ROOT, "node_modules/three/examples/jsm/libs/draco")],
];

export interface PageHostEvents {
  onHello(msg: Extract<PageToHost, { t: "hello" }>): void;
  onFrame(buf: Uint8Array): void;
  onClose(): void;
  onError(msg: string): void;
}

export class PageHost {
  readonly token = crypto.randomUUID().replace(/-/g, "");
  private server!: ReturnType<typeof Bun.serve>;
  private socket: ServerWebSocket<unknown> | null = null;
  private browser: ReturnType<typeof Bun.spawn> | null = null;
  private profileDir = "";
  private bundle = "";
  htmlSha256?: string;
  url = "";

  constructor(private entry: string, private ev: PageHostEvents, private logFile: string, private params: Record<string, string> = {},
    private htmlFile?: string) {}

  async start(benchmarkBundle?: string): Promise<void> {
    const river = this.htmlFile && riverPage(this.htmlFile);
    if (river) {
      this.htmlSha256 = river.sha256;
      const built = await Bun.build({ entrypoints: [path.join(ROOT, this.entry)], target: "browser", format: "iife", plugins: [gameThree] });
      if (!built.success) throw new Error("game adapter build failed:\n" + built.logs.join("\n"));
      this.bundle = await built.outputs[0].text();
    } else if (benchmarkBundle) {
      // Repeated fixed-frame trials share one previously verified browser build.
      if (!/^[0-9a-f]{64}$/.test(benchmarkBundle)) throw new Error("invalid benchmark bundle hash");
      const bytes = fs.readFileSync(path.join(ROOT, ".cache/bench", benchmarkBundle + ".js"));
      if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== benchmarkBundle)
        throw new Error("benchmark bundle checksum mismatch");
      this.bundle = bytes.toString("utf8");
    } else {
      const built = await Bun.build({ entrypoints: [path.join(ROOT, this.entry)], target: "browser", minify: false, sourcemap: "inline" });
      if (!built.success) throw new Error("bundle failed:\n" + built.logs.join("\n"));
      this.bundle = await built.outputs[0].text();
    }
    const page = `<!doctype html><meta charset="utf-8"><title>three-terminal</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:#000}canvas{display:block}</style>
<script type="module" src="/app.js"></script>`;

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => {
        const u = new URL(req.url);
        if (river && u.pathname === "/frame-worker.js") {
          if (u.searchParams.get("token") !== this.token) return new Response("forbidden", { status: 403 });
          return new Response(Bun.file(path.join(ROOT, "src/sdk/frame-worker.js")), { headers: {
            "content-type": "text/javascript", "cache-control": "no-store",
            "content-security-policy": "default-src 'none'; connect-src ws://127.0.0.1:" + server.port,
          } });
        }
        if (river && u.pathname === "/") {
          if (u.searchParams.get("token") !== this.token) return new Response("forbidden", { status: 403 });
          return new Response(river.html, { headers: {
            "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
            "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self' data: blob: ws://127.0.0.1:" + server.port,
          } });
        }
        if (river && u.pathname === "/error" && req.method === "POST" && u.searchParams.get("token") === this.token) {
          void req.text().then(text => this.ev.onError("river: " + text.slice(0, 500)),
            () => this.ev.onError("river: incomplete error report"));
          return new Response(null, { status: 204 });
        }
        if (u.pathname === "/") return new Response(page, { headers: { "content-type": "text/html" } });
        if (u.pathname === "/app.js") return new Response(this.bundle, { headers: { "content-type": "text/javascript" } });
        // Static assets for scenes (.eval/assets: third-party test models) and the three.js Draco decoder.
        for (const [prefix, dir] of river ? [] : STATIC) {
          if (!u.pathname.startsWith(prefix)) continue;
          const file = path.resolve(dir, decodeURIComponent(u.pathname.slice(prefix.length)));
          if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return new Response("not found", { status: 404 });
          return new Response(Bun.file(file));
        }
        if (u.pathname === "/ws") {
          if (u.searchParams.get("token") !== this.token || this.socket) return new Response("forbidden", { status: 403 });
          return server.upgrade(req, { data: undefined }) ? undefined : new Response("upgrade failed", { status: 400 });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        maxPayloadLength: FRAME_HEADER_BYTES + MAX_FRAME_PIXELS * 4,
        backpressureLimit: 1 << 20,
        open: (ws) => { this.socket = ws; },
        message: (_ws, msg) => {
          if (typeof msg === "string") {
            let m: PageToHost;
            try { m = JSON.parse(msg); } catch { return; }
            if (m.t === "hello") this.ev.onHello(m);
            else if (m.t === "error") this.ev.onError(m.message);
            else if (m.t === "log") fs.appendFileSync(this.logFile.replace(/chromium\.log$/, "page.log"), `[${m.level}] ${m.message}\n`);
            return;
          }
          this.ev.onFrame(msg as unknown as Uint8Array);
        },
        close: () => { this.socket = null; this.ev.onClose(); },
      },
    });
    const extra = new URLSearchParams(this.params).toString();
    this.url = `http://127.0.0.1:${this.server.port}/?token=${this.token}${extra ? "&" + extra : ""}`;
  }

  send(m: HostToPage) { this.socket?.send(JSON.stringify(m)); }
  get connected() { return this.socket !== null; }

  launchBrowser(angle: string, binary = "chromium") {
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "three-terminal-chromium-"));
    this.browser = Bun.spawn([binary, ...chromiumFlags(angle, this.profileDir), this.url], { stdout: "ignore", stderr: Bun.file(this.logFile) });
  }

  async stop() {
    try { this.socket?.close(); } catch {}
    if (this.browser) {
      this.browser.kill("SIGTERM");
      const t = setTimeout(() => this.browser?.kill("SIGKILL"), 2000);
      await this.browser.exited; clearTimeout(t);
    }
    this.server?.stop(true);
    if (this.profileDir) fs.rmSync(this.profileDir, { recursive: true, force: true });
  }
}

/** Hidden Chromium on the real GPU. The page is the game: never let Chromium throttle its timers or rAF. */
export function chromiumFlags(angle: string, profileDir: string): string[] {
  const flags = [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio",
    "--ignore-gpu-blocklist", "--enable-gpu",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--window-size=1280,720", `--user-data-dir=${profileDir}`,
  ];
  if (angle === "vulkan") flags.push("--use-angle=vulkan", "--enable-features=Vulkan");
  else if (angle !== "default") flags.push(`--use-angle=${angle}`);
  return flags;
}
