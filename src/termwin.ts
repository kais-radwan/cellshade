// Opens a fresh terminal window at a chosen font size and runs a command in it; your terminal config is not touched.
// The dense octant grid wants tiny cells (Ghostty --font-size=1 gives 2x4 px cells on a 2x buffer), and zooming by
// hand before every run is error-prone. Used by `cli.ts --font-size` and tools/termbench.ts.
//   bun src/termwin.ts [--term ghostty|alacritty] [--font-size N] [--windowed] [--hold] -- command [args...]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WindowOptions {
  /** ghostty | alacritty; default $TT_TERM, else the terminal this runs in if supported, else ghostty. */
  term?: string;
  fontSize?: number;
  /** Fullscreen unless set, so the grid does not depend on tiling or the last window size. */
  windowed?: boolean;
  /** Keep the window open after the command exits, to read its output. */
  hold?: boolean;
  env?: Record<string, string>;
}

const LAUNCHERS: Record<string, (o: WindowOptions, cmd: string[]) => string[]> = {
  // --gtk-single-instance=false: a process of our own per window, so waiting for it means waiting for the window
  ghostty: (o, cmd) => ["ghostty", "--gtk-single-instance=false", "--window-padding-x=0", "--window-padding-y=0",
    ...(o.fontSize ? [`--font-size=${o.fontSize}`] : []), ...(o.windowed ? [] : ["--fullscreen=true"]),
    ...(o.hold ? ["--wait-after-command=true"] : []), "-e", ...cmd],
  alacritty: (o, cmd) => ["alacritty", "-o", "window.padding.x=0", "-o", "window.padding.y=0",
    ...(o.fontSize ? ["-o", `font.size=${o.fontSize}`] : []), ...(o.windowed ? [] : ["-o", 'window.startup_mode="Fullscreen"']),
    ...(o.hold ? ["--hold"] : []), "-e", ...cmd],
};
export const TERMINALS = Object.keys(LAUNCHERS);

export function defaultTerm(): string {
  const t = process.env.TT_TERM ?? process.env.TERM_PROGRAM ?? "";
  return t in LAUNCHERS ? t : "ghostty";
}

/** Runs `cmd` in a new window and resolves once the window has closed, with the command's exit code (-1: unknown). */
export async function runInWindow(cmd: string[], o: WindowOptions = {}): Promise<number> {
  const term = o.term ?? defaultTerm();
  const launch = LAUNCHERS[term];
  if (!launch) throw new Error(`unknown terminal "${term}" (supported: ${TERMINALS.join(", ")})`);
  // Emulators do not pass the command's exit status through: a wrapper writes it to a file.
  const status = path.join(os.tmpdir(), `tt-window-${process.pid}-${Date.now()}.status`);
  const wrapped = ["sh", "-c", '"$@"; echo $? > "$TT_STATUS_FILE"', "sh", ...cmd];
  const proc = Bun.spawn(launch(o, wrapped), {
    cwd: process.cwd(), env: { ...process.env, ...o.env, TT_STATUS_FILE: status }, stdout: "ignore", stderr: "ignore",
  });
  await proc.exited;
  try { return +fs.readFileSync(status, "utf8").trim(); } catch { return -1; } finally { fs.rmSync(status, { force: true }); }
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
    console.log("usage: bun src/termwin.ts [--term ghostty|alacritty] [--font-size N] [--windowed] [--hold] -- command [args...]");
    process.exit(2);
  }
  const fs_ = val("--font-size");
  const code = await runInWindow(cmd, { term: val("--term"), fontSize: fs_ ? +fs_ : undefined, windowed: own.includes("--windowed"), hold: own.includes("--hold") });
  process.exit(code < 0 ? 1 : code);
}
