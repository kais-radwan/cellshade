// Terminal session: raw mode, capability probing, input decoding, ordered single-writer output, and cleanup.
import fs from "node:fs";
import { isLegacyTerm, leaveRawMode, parseReplies, probeSequence, queryTerminal, resolveCaps, tmuxClient, type DisplayCaps, type Overrides } from "./caps";
import type { TerminalInputEvent } from "./protocol";

const ESC = "\x1b";
const CSI = "\x1b[";

export interface TerminalCaps {
  kittyKeyboard: boolean;
  sgrPixels: boolean; // mode 1016: mouse reports in pixels instead of cells
  syncUpdate: boolean; // mode 2026 confirmed by DECRQM
  termProgram: string;
  /** Cell size in pixels from XTWINOPS (CSI 16 t), or null when the terminal does not report it. */
  cellPx: { w: number; h: number } | null;
}

export type HostKey = "quit" | "cycle-backend" | "toggle-hud" | "pause" | "repaint";

export const hostKeys: Record<string, HostKey> = { q: "quit", b: "cycle-backend", i: "toggle-hud", p: "pause", r: "repaint" };

export interface TerminalHandlers {
  onInput(e: TerminalInputEvent): void;
  onHostKey(k: HostKey): void;
  onResize(cols: number, rows: number): void;
  /** The terminal reported a (possibly new) cell pixel size, e.g. after a font-size change. */
  onCellSize?(w: number, h: number): void;
}

/** Maps kitty keyboard-protocol key codes (and legacy bytes) to DOM-style KeyboardEvent.code names. */
const KITTY_FUNCTIONAL: Record<string, string> = {
  A: "ArrowUp", B: "ArrowDown", C: "ArrowRight", D: "ArrowLeft", H: "Home", F: "End",
};
export function codeForCodepoint(cp: number): string | null {
  if (cp >= 97 && cp <= 122) return "Key" + String.fromCharCode(cp - 32);
  if (cp >= 65 && cp <= 90) return "Key" + String.fromCharCode(cp);
  if (cp >= 48 && cp <= 57) return "Digit" + String.fromCharCode(cp);
  switch (cp) {
    case 32: return "Space";
    case 13: return "Enter";
    case 9: return "Tab";
    case 27: return "Escape";
    case 127: return "Backspace";
    case 57441: case 57447: return "ShiftLeft"; // left/right shift
    case 57442: case 57448: return "ControlLeft";
    case 57443: case 57449: return "AltLeft";
  }
  return null;
}

export class TerminalSession {
  caps: TerminalCaps = { kittyKeyboard: false, sgrPixels: false, syncUpdate: false, termProgram: "", cellPx: null };
  /** Colour depth, glyph tier and palette, resolved in start(). */
  display!: DisplayCaps;
  probeMs = 0;
  cols = 80;
  rows = 24;
  private active = false;
  private pending = ""; // undecoded input bytes
  private legacyHeld = new Map<string, ReturnType<typeof setTimeout>>();
  private mouseDown = false;
  private lastMouse: [number, number] | null = null;
  private writing = false;
  private writeFd = 1;
  private writeQueue: Uint8Array[][] = [];
  private writeWaiters: (() => void)[] = [];
  private cleanupHooks: (() => void)[] = [];
  bytesWritten = 0;
  lastWriteMs = 0;

  constructor(private h: TerminalHandlers, private overrides: Overrides = {}) {}

  get isTTY(): boolean {
    return !!process.stdout.isTTY && !!process.stdin.isTTY;
  }

  async start(): Promise<void> {
    if (!this.isTTY) throw new Error("stdout/stdin must be a terminal (use `bench --sink` for headless runs)");
    if ((process.env.TERM ?? "") === "dumb") throw new Error("TERM=dumb has no cursor addressing, so frames cannot be drawn in place; run in a terminal emulator or set TERM (e.g. TERM=vt100)");
    this.active = true;
    this.cols = process.stdout.columns || 80;
    this.rows = process.stdout.rows || 24;
    this.caps.termProgram = process.env.TERM_PROGRAM ?? process.env.TERM ?? "";

    // Install cleanup before touching terminal modes, so any failure path restores the terminal.
    const restore = () => this.restore();
    const quit = () => this.h.onHostKey("quit");
    const resize = () => this.checkResize();
    const fail = (e: Error) => { this.restore(); console.error(e); process.exit(1); };
    process.on("exit", restore);
    this.onCleanup(() => process.off("exit", restore));
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(sig, quit);
      this.onCleanup(() => process.off(sig, quit));
    }
    process.on("uncaughtException", fail);
    process.on("SIGWINCH", resize);
    process.stdout.on("resize", resize);
    this.onCleanup(() => {
      process.off("uncaughtException", fail);
      process.off("SIGWINCH", resize);
      process.stdout.off("resize", resize);
    });

    // Alternate screen first: terminals that print unknown probe sequences as text do so where 2J clears it.
    fs.writeSync(1, `${CSI}?1049h${CSI}?25l`);
    await this.probe();
    // stdin and stdout often share a nonblocking file description. A fresh
    // blocking descriptor lets the async fs worker sleep until the pty has
    // space, instead of paying a JS timer tick on every EAGAIN.
    if (process.platform === "linux") {
      try { this.writeFd = fs.openSync("/proc/self/fd/1", fs.constants.O_WRONLY | fs.constants.O_NOCTTY); }
      catch { /* restricted procfs: use stdout and retry short writes */ }
    }
    const onData = (d: Buffer) => this.onData(d.toString("latin1"));
    process.stdin.on("data", onData);
    this.onCleanup(() => process.stdin.off("data", onData));
    process.stdin.resume();
    let init = `${CSI}?7l${CSI}H${CSI}0m${CSI}2J`;
    if (this.caps.kittyKeyboard) init += `${CSI}>11u`; // disambiguate | report press/repeat/release | all keys as escapes
    init += `${CSI}?1000h${CSI}?1002h${CSI}?1006h${CSI}?1004h`; // buttons, drag motion, SGR encoding, focus events
    if (this.caps.sgrPixels) init += `${CSI}?1016h`;
    fs.writeSync(1, init);
  }

  /**
   * One batch of capability queries (kitty keyboard, SGR-pixel mouse, ?2026, cell size, XTVERSION, DA2,
   * DECRQSS 24-bit round trip, XTGETTCAP, OSC 4/10/11), bounded by a DA1 reply or a timeout, so terminals that
   * ignore probes cannot hang startup. Legacy TERMs (vt*, linux, dumb) only get DA1. Replies that arrive late
   * are swallowed by the input decoder.
   */
  private async probe(): Promise<void> {
    const env = process.env;
    const legacy = isLegacyTerm(env);
    const mux = env.TMUX ? "tmux" : env.STY ? "screen" : "";
    const t0 = performance.now();
    const raw = await queryTerminal(probeSequence(legacy, mux), env.SSH_CONNECTION ? 1000 : 500);
    this.probeMs = performance.now() - t0;
    const r = parseReplies(raw);
    this.caps.kittyKeyboard = r.kitty;
    this.caps.sgrPixels = r.sgrPixels;
    this.caps.syncUpdate = r.sync === true;
    this.caps.cellPx = r.cellPx;
    this.display = resolveCaps(env, r, this.overrides, tmuxClient(env));
    if (!r.answered) this.display.reasons.push(`no DA1 reply within ${Math.round(this.probeMs)} ms (terminal ignores probes)`);
  }

  private checkResize() {
    // Font-size changes alter the cell pixel size too: ask again; the reply arrives as input (CSI 6;h;w t).
    if (this.active && this.caps.cellPx) void this.write(new TextEncoder().encode(`${CSI}16t`));
    const c = process.stdout.columns || this.cols, r = process.stdout.rows || this.rows;
    if (c !== this.cols || r !== this.rows) {
      this.cols = c; this.rows = r;
      this.h.onResize(c, r);
    }
  }

  restore(): void {
    if (!this.active) return;
    this.active = false;
    for (const t of this.legacyHeld.values()) clearTimeout(t);
    let s = `${CSI}?2026l${CSI}0m`;
    if (this.caps.kittyKeyboard) s += `${CSI}<u`;
    if (this.caps.sgrPixels) s += `${CSI}?1016l`;
    s += `${CSI}?1004l${CSI}?1006l${CSI}?1002l${CSI}?1000l${CSI}?7h${CSI}?25h${CSI}?1049l`;
    try { fs.writeSync(this.writeFd, s); } catch {}
    if (this.writeFd !== 1) { fs.closeSync(this.writeFd); this.writeFd = 1; }
    try { leaveRawMode(); process.stdin.pause(); } catch {}
    for (const f of this.cleanupHooks.splice(0)) try { f(); } catch {}
  }

  onCleanup(f: () => void) { this.cleanupHooks.push(f); }

  /** Wait for outstanding HUD and probe writes before switching screens. */
  drain(): Promise<void> {
    return this.writing ? this.write(new Uint8Array(0)) : Promise.resolve();
  }

  /**
   * Ordered single-writer output. Resolves once the bytes have been handed to the terminal in full.
   * Callers apply backpressure by awaiting this before encoding the next frame.
   */
  write(chunk: Uint8Array | Uint8Array[]): Promise<void> {
    const parts = (Array.isArray(chunk) ? chunk : [chunk]).filter((p) => p.length);
    if (!parts.length && !this.writing) return Promise.resolve();
    return new Promise((resolve) => {
      this.writeQueue.push(parts);
      this.writeWaiters.push(resolve);
      if (!this.writing) this.pump();
    });
  }

  private pump() {
    const parts = this.writeQueue.shift();
    const done = this.writeWaiters.shift();
    if (!parts || !done) { this.writing = false; return; }
    if (!parts.length) { done(); this.pump(); return; }
    this.writing = true;
    const t0 = performance.now();
    const step = () => {
      fs.writev(this.writeFd, parts, (err, n) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code === "EAGAIN") return setTimeout(step, 1);
          done(); this.pump(); return; // terminal gone; the session will notice on exit
        }
        this.bytesWritten += n;
        while (parts.length && n >= parts[0].length) n -= parts.shift()!.length;
        if (parts.length) {
          if (n) parts[0] = parts[0].subarray(n);
          return step();
        }
        this.lastWriteMs = performance.now() - t0;
        done();
        this.pump();
      });
    };
    step();
  }

  // ---------------------------------------------------------------------------------------------- input
  private onData(s: string) {
    this.pending += s;
    this.decode();
  }

  private decode() {
    let s = this.pending;
    let i = 0;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 0x1b) {
        if (i + 1 >= s.length) {
          // A lone ESC at the end of a read is the Escape key (sequences arrive in one read in practice).
          this.legacyKey("Escape"); i++; continue;
        }
        if (s[i + 1] === "[") {
          const m = /^\x1b\[([<?>=]?)([\d;:]*)([ -\/]*)([@-~])/.exec(s.slice(i, i + 64));
          if (!m) {
            if (s.length - i < 64 && !/[@-~]/.test(s.slice(i + 2))) break; // incomplete; wait for more
            i += 2; continue;
          }
          if (!m[3]) this.csi(m[1], m[2], m[4]); // intermediates ($y, ...) only appear in capability replies
          i += m[0].length;
          continue;
        }
        if ("P]_^X".includes(s[i + 1])) { // DCS/OSC/APC/PM/SOS: capability replies (possibly late); swallow
          const end = /\x07|\x1b\\/.exec(s.slice(i + 2));
          if (!end) { if (s.length - i < 4096) break; i += 2; continue; }
          i += 2 + end.index + end[0].length;
          continue;
        }
        if (s[i + 1] === "O" && i + 2 < s.length) { // SS3 arrows from legacy keypad mode
          const name = KITTY_FUNCTIONAL[s[i + 2]];
          if (name) this.legacyKey(name);
          i += 3; continue;
        }
        this.legacyKey("Escape"); i++; continue;
      }
      // Plain bytes only arrive when the kitty protocol is unavailable.
      if (ch === 3) this.h.onHostKey("quit");
      else {
        const c = String.fromCharCode(ch);
        if (!this.hostKeyChar(c)) {
          const code = codeForCodepoint(ch);
          if (code) this.legacyKey(code);
        }
      }
      i++;
    }
    this.pending = s.slice(i);
  }

  private hostKeyChar(c: string): boolean {
    if (hostKeys[c]) { this.h.onHostKey(hostKeys[c]); return true; }
    return false;
  }

  private csi(prefix: string, params: string, final: string) {
    if (prefix === "<" && (final === "M" || final === "m")) return this.mouse(params, final === "M");
    if (prefix === "" && params === "" && (final === "I" || final === "O")) {
      if (final === "O") this.releaseAll();
      return;
    }
    if (prefix === "" && final === "t") {
      const [kind, h, w] = params.split(";").map(Number);
      if (kind === 6 && h > 0 && w > 0 && (w !== this.caps.cellPx?.w || h !== this.caps.cellPx?.h)) {
        this.caps.cellPx = { w, h };
        this.h.onCellSize?.(w, h);
      }
      return;
    }
    if (prefix !== "") return; // stray capability replies
    const fields = params.split(";");
    const [mods, event] = (fields[1] ?? "1").split(":").map((v) => parseInt(v || "1", 10));
    const kind = event === 3 ? "release" : event === 2 ? "repeat" : "press";
    let code: string | null = null;
    if (final === "u") code = codeForCodepoint(parseInt(fields[0].split(":")[0], 10));
    else if (KITTY_FUNCTIONAL[final]) code = KITTY_FUNCTIONAL[final];
    if (!code) return;
    const ctrl = ((mods - 1) & 4) !== 0;
    if (!this.caps.kittyKeyboard) return this.legacyKey(code); // legacy arrows arrive as CSI A/B/C/D
    if (kind === "press") {
      if (ctrl && code === "KeyC") return this.h.onHostKey("quit");
      const hk = !ctrl && code.startsWith("Key") ? code.slice(3).toLowerCase() : code === "Escape" ? "q" : "";
      if (hk && this.hostKeyChar(hk)) return;
    }
    this.h.onInput({ type: "key", code, down: kind !== "release", repeat: kind === "repeat" });
  }

  /** Legacy terminals send no releases: synthesize one after a hold window that autorepeat keeps extending. */
  private legacyKey(code: string) {
    if (code === "Escape") return this.h.onHostKey("quit");
    const prev = this.legacyHeld.get(code);
    if (prev) clearTimeout(prev);
    else this.h.onInput({ type: "key", code, down: true, synthetic: true });
    // First press waits out the OS autorepeat delay (~500 ms); repeats then arrive every ~30 ms.
    const hold = prev ? 90 : 520;
    this.legacyHeld.set(code, setTimeout(() => {
      this.legacyHeld.delete(code);
      this.h.onInput({ type: "key", code, down: false, synthetic: true });
    }, hold));
  }

  private releaseAll() {
    for (const [code, t] of this.legacyHeld) { clearTimeout(t); this.h.onInput({ type: "key", code, down: false, synthetic: true }); }
    this.legacyHeld.clear();
    this.mouseDown = false; this.lastMouse = null;
    this.h.onInput({ type: "blur" });
  }

  private mouse(params: string, press: boolean) {
    const [b, x, y] = params.split(";").map((v) => parseInt(v, 10));
    if (b === 64 || b === 65) return this.h.onInput({ type: "wheel", delta: b === 64 ? -1 : 1 });
    const motion = (b & 32) !== 0;
    if (!motion) {
      const down = press && (b & 3) !== 3;
      if (down !== this.mouseDown) this.h.onInput({ type: "drag", down });
      this.mouseDown = down;
      this.lastMouse = this.mouseDown ? [x, y] : null;
      return;
    }
    if (!this.mouseDown || !this.lastMouse) { this.lastMouse = [x, y]; return; }
    // Normalise to "cell widths" so look speed is the same in cell and pixel mouse modes.
    const scale = this.caps.sgrPixels ? 1 / 8 : 1;
    const dx = (x - this.lastMouse[0]) * scale, dy = (y - this.lastMouse[1]) * scale * (this.caps.sgrPixels ? 1 : 2);
    this.lastMouse = [x, y];
    if (dx || dy) this.h.onInput({ type: "look", dx, dy });
  }
}

/** Removes C0/C1 controls so untrusted strings (GPU names, errors) cannot inject escape sequences. */
export function sanitize(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}
export { ESC, CSI };
