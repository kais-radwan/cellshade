// Client for backends/aniterm/worker.py: one frame in flight, ordered replies, bounded messages.
import path from "node:path";
import {
  W_IN_FRAME, W_IN_QUIT, W_IN_RESET, W_OUT_ERROR, W_OUT_FRAME, W_OUT_READY, WORKER_HEADER_BYTES, WORKER_MAGIC,
} from "../protocol";
import type { Backend, BackendOutput, GridSpec } from "./types";

const ROOT = path.resolve(import.meta.dir, "../..");
const PYTHON = path.join(ROOT, ".venv/bin/python");
const WORKER = path.join(ROOT, "backends/aniterm/worker.py");

export interface WorkerOptions {
  backend: "aniterm" | "glyph-fit";
  glyphs: string;
  tolerance: number;
  threads: number;
  logFile: string;
}

export class WorkerBackend implements Backend {
  readonly name: string;
  info: Record<string, unknown> = {};
  private proc!: ReturnType<typeof Bun.spawn>;
  private buf = new Uint8Array(1 << 20);
  private len = 0;
  private waiter: ((m: { kind: number; frameId: number; renderMs: number; encodeMs: number; payload: Uint8Array }) => void) | null = null;
  private failed: Error | null = null;
  private grid: GridSpec | null = null;
  private frameId = 0;
  private header = new Uint8Array(WORKER_HEADER_BYTES);

  constructor(private opts: WorkerOptions) { this.name = opts.backend; }

  cellRaster() { return { w: 6, h: 12 }; }
  get description() {
    const i = this.info as { device?: string; renderer?: string; glyph_tier?: string };
    return `${this.name} (${i.renderer ?? "exact solver"}, ${i.device ?? "?"}, ${i.glyph_tier ?? "?"} glyphs)`;
  }

  async init() {
    this.proc = Bun.spawn([PYTHON, "-I", WORKER, "--backend", this.opts.backend, "--glyphs", this.opts.glyphs,
      "--tolerance", String(this.opts.tolerance), "--threads", String(this.opts.threads)], {
      stdin: "pipe", stdout: "pipe", stderr: Bun.file(this.opts.logFile),
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    this.readLoop();
    const ready = await this.next(120_000);
    if (ready.kind !== W_OUT_READY) throw new Error("worker did not report ready");
    this.info = JSON.parse(new TextDecoder().decode(ready.payload));
  }

  private async readLoop() {
    try {
      for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
        if (this.len + chunk.length > this.buf.length) {
          const nb = new Uint8Array(Math.max(this.buf.length * 2, this.len + chunk.length));
          nb.set(this.buf.subarray(0, this.len)); this.buf = nb;
        }
        this.buf.set(chunk, this.len); this.len += chunk.length;
        this.drain();
      }
      this.fail(new Error(`worker exited (code ${await this.proc.exited}); see ${this.opts.logFile}`));
    } catch (e) { this.fail(e as Error); }
  }

  private drain() {
    while (this.len >= WORKER_HEADER_BYTES) {
      const v = new DataView(this.buf.buffer, 0, WORKER_HEADER_BYTES);
      if (v.getUint32(0, true) !== WORKER_MAGIC) return this.fail(new Error("worker protocol desync"));
      const plen = v.getUint32(20, true);
      if (plen > 64 << 20) return this.fail(new Error("worker reply too large"));
      if (this.len < WORKER_HEADER_BYTES + plen) return;
      const msg = {
        kind: v.getUint8(4), frameId: v.getUint32(8, true), renderMs: v.getFloat32(12, true), encodeMs: v.getFloat32(16, true),
        payload: this.buf.slice(WORKER_HEADER_BYTES, WORKER_HEADER_BYTES + plen),
      };
      this.buf.copyWithin(0, WORKER_HEADER_BYTES + plen, this.len);
      this.len -= WORKER_HEADER_BYTES + plen;
      const w = this.waiter; this.waiter = null;
      if (w) w(msg);
    }
  }

  private fail(e: Error) {
    this.failed ??= e;
    const w = this.waiter; this.waiter = null;
    if (w) w({ kind: -1, frameId: 0, renderMs: 0, encodeMs: 0, payload: new Uint8Array() });
  }

  private next(timeoutMs = 30_000) {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise<{ kind: number; frameId: number; renderMs: number; encodeMs: number; payload: Uint8Array }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("worker timed out")), timeoutMs);
      this.waiter = (m) => { clearTimeout(t); m.kind === -1 ? reject(this.failed) : resolve(m); };
    });
  }

  private send(kind: number, width: number, height: number, payload?: Uint8Array) {
    const v = new DataView(this.header.buffer);
    v.setUint32(0, WORKER_MAGIC, true); v.setUint8(4, kind);
    v.setUint32(8, this.frameId, true); v.setUint16(12, width, true); v.setUint16(14, height, true);
    v.setUint16(16, this.grid?.top ?? 0, true); v.setUint16(18, this.grid?.left ?? 0, true);
    v.setUint32(20, payload?.length ?? 0, true);
    const sink = this.proc.stdin as import("bun").FileSink;
    sink.write(this.header);
    if (payload) sink.write(payload);
    sink.flush();
  }

  async reset(grid: GridSpec) {
    this.grid = grid;
    this.send(W_IN_RESET, 0, 0);
  }

  async render(pixels: Uint8Array, width: number, height: number): Promise<BackendOutput> {
    this.frameId++;
    const reply = this.next();
    this.send(W_IN_FRAME, width, height, pixels);
    const m = await reply;
    if (m.kind === W_OUT_ERROR) throw new Error("worker: " + new TextDecoder().decode(m.payload));
    if (m.kind !== W_OUT_FRAME || m.frameId !== this.frameId) throw new Error("worker reply out of order");
    return { ansi: m.payload, renderMs: m.renderMs, encodeMs: m.encodeMs };
  }

  async dispose() {
    try { this.send(W_IN_QUIT, 0, 0); } catch {}
    const t = setTimeout(() => this.proc.kill(), 1000);
    await this.proc.exited; clearTimeout(t);
  }
}
