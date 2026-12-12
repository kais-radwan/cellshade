// Opens a fresh terminal window at a chosen font size and runs a command in it; your terminal config is not touched.
// The dense octant grid wants tiny cells (Ghostty --font-size=1 gives 2x4 px cells on a 2x buffer), and zooming by
// hand before every run is error-prone. Used by `cli.ts --font-size` and tools/termbench.ts.
//   bun src/termwin.ts [--term NAME] [--font-size N] [--windowed] [--hold] -- command [args...]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WindowOptions {
  /** Default $TT_TERM, else the terminal this runs in if supported, else ghostty. */
  term?: string;
  fontSize?: number;
  /** Fullscreen unless set, so the grid does not depend on tiling or the last window size. */
  windowed?: boolean;
  /** Keep the window open after the command exits, to read its output. */
  hold?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  stderrFile?: string;
}

const LAUNCHERS: Record<string, (o: WindowOptions, cmd: string[]) => string[]> = {
  // --gtk-single-instance=false: a process of our own per window, so waiting for it means waiting for the window
  ghostty: (o, cmd) => ["ghostty", "--gtk-single-instance=false", "--window-padding-x=0", "--window-padding-y=0",
    ...(o.fontSize ? [`--font-size=${o.fontSize}`] : []), ...(o.windowed ? [] : ["--fullscreen=true"]),
    ...(o.hold ? ["--wait-after-command=true"] : []), "-e", ...cmd],
  alacritty: (o, cmd) => ["alacritty", "-o", "window.padding.x=0", "-o", "window.padding.y=0",
    ...(o.fontSize ? ["-o", `font.size=${o.fontSize}`] : []), ...(o.windowed ? [] : ["-o", 'window.startup_mode="Fullscreen"']),
    ...(o.hold ? ["--hold"] : []), "-e", ...cmd],
  kitty: (o, cmd) => ["kitty", ...(o.fontSize ? ["-o", `font_size=${o.fontSize}`] : []),
    ...(o.windowed ? [] : ["--start-as=fullscreen"]), ...(o.hold ? ["--hold"] : []), ...cmd],
  foot: (o, cmd) => ["foot", ...(o.fontSize ? [`--font=monospace:size=${o.fontSize}`] : []),
    ...(o.windowed ? [] : ["--fullscreen"]), ...(o.hold ? ["--hold"] : []), ...cmd],
  // WezTerm start lacks a fullscreen flag. A kiosk compositor can still force fullscreen.
  wezterm: (o, cmd) => ["wezterm", "--config", `exit_behavior="${o.hold ? "Hold" : "Close"}"`,
    ...(o.fontSize ? ["--config", `font_size=${o.fontSize}`] : []),
    "start", "--always-new-process", "--no-auto-connect", "--cwd", process.cwd(), "--", ...cmd],
  "xfce4-terminal": (o, cmd) => ["xfce4-terminal", "--disable-server", "--hide-menubar", "--hide-scrollbar",
    ...(o.fontSize ? [`--font=Monospace ${o.fontSize}`] : []), ...(o.windowed ? [] : ["--fullscreen"]),
    ...(o.hold ? ["--hold"] : []), "--execute", ...cmd],
  xterm: (o, cmd) => ["xterm", "-u8", ...(o.fontSize ? ["-fa", "monospace", "-fs", String(o.fontSize)] : []),
    ...(o.windowed ? [] : ["-fullscreen"]), ...(o.hold ? ["-hold"] : []), "-e", ...cmd],
};
export const TERMINALS = Object.keys(LAUNCHERS);

export function defaultTerm(): string {
  const t = process.env.TT_TERM ?? process.env.TERM_PROGRAM ?? "";
  return Object.hasOwn(LAUNCHERS, t) ? t : "ghostty";
}

/** Runs `cmd` in a new window and resolves once the window has closed, with the command's exit code (-1: unknown). */
export async function runInWindow(cmd: string[], o: WindowOptions = {}): Promise<number> {
  const term = o.term ?? defaultTerm();
  const launch = LAUNCHERS[term];
  if (!Object.hasOwn(LAUNCHERS, term)) throw new Error(`unknown terminal "${term}" (supported: ${TERMINALS.join(", ")})`);
  // Emulators do not pass the command's exit status through: a wrapper writes it to a file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-window-"));
  const status = path.join(dir, "status");
  const wrapped = ["sh", "-c", '"$@"; echo $? > "$TT_STATUS_FILE"', "sh", ...cmd];
  try {
    const proc = Bun.spawn(launch(o, wrapped), {
      cwd: process.cwd(), env: { ...process.env, ...o.env, TT_STATUS_FILE: status },
      stdout: "ignore", stderr: o.stderrFile ? Bun.file(o.stderrFile) : "ignore",
    });
    const timer = o.timeoutMs ? setTimeout(() => proc.kill("SIGKILL"), o.timeoutMs) : undefined;
    try { await proc.exited; } finally { clearTimeout(timer); }
    return fs.existsSync(status) ? +fs.readFileSync(status, "utf8").trim() : -1;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Removes --font-size / --term / --windowed (and their values) from an argument list. */
export function stripWindowArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--font-size" || a === "--term") { i++; continue; }
    if (a.startsWith("--font-size=") || a.startsWith("--term=") || a === "--windowed") continue;
    out.push(a);
  }
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2), sep = argv.indexOf("--");
  const own = sep < 0 ? argv : argv.slice(0, sep), cmd = sep < 0 ? [] : argv.slice(sep + 1);
  const val = (k: string) => { const i = own.indexOf(k); return i >= 0 ? own[i + 1] : own.find((a) => a.startsWith(k + "="))?.slice(k.length + 1); };
  if (!cmd.length) {
    console.log(`usage: bun src/termwin.ts [--term ${TERMINALS.join("|")}] [--font-size N] [--windowed] [--hold] -- command [args...]`);
    process.exit(2);
  }
  const fs_ = val("--font-size");
  const code = await runInWindow(cmd, { term: val("--term"), fontSize: fs_ ? +fs_ : undefined, windowed: own.includes("--windowed"), hold: own.includes("--hold") });
  process.exit(code < 0 ? 1 : code);
}
