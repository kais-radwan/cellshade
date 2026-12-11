// Display capability detection: which colours and which glyphs the terminal can really show.
//
// Evidence, strongest first:
//   1. manual overrides (--colors, --glyphs);
//   2. NO_COLOR (mono) and the locale (no UTF-8 -> ASCII only);
//   3. the multiplexer's limits: tmux is asked about its client terminal (termname, RGB feature, XTVERSION,
//      UTF-8) with `tmux display-message`; GNU screen is capped at 256 colours and quadrant glyphs;
//   4. probe replies, all bounded by a final DA1 that every terminal answers: XTVERSION (CSI > 0 q), DA2,
//      DECRQSS round trip of a 24-bit SGR (set 38;2;1;2;3, read it back), XTGETTCAP RGB/colors, OSC 4/10/11
//      palette queries, DECRQM 2026 (synchronized output);
//   5. a known-terminal table keyed on XTVERSION / TERM / TERM_PROGRAM / terminal-specific env variables;
//   6. COLORTERM and terminfo (colors#, RGB/Tc, *-direct).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { VGA16, XTERM16, type RGB } from "./palette";

export type ColorTier = "truecolor" | "256" | "16" | "8" | "mono";
export type GlyphTier = "octant" | "legacy13" | "quadrant" | "halfblock" | "ascii";
export const COLOR_TIERS: ColorTier[] = ["truecolor", "256", "16", "8", "mono"];
export const GLYPH_TIERS: GlyphTier[] = ["octant", "legacy13", "quadrant", "halfblock", "ascii"];

export interface DisplayCaps {
  color: ColorTier;
  glyphs: GlyphTier;
  /** How ANSI colours 0..15 look on this terminal: OSC 4 replies, else a known default. */
  palette16: RGB[];
  paletteSource: "osc4" | "xterm" | "vga";
  defaultFg: RGB;
  defaultBg: RGB;
  /** Linux console: bright foregrounds come from bold (SGR 1 + 3x), backgrounds only have 8 colours. */
  boldBright: boolean;
  /** Synchronized output (?2026) confirmed by DECRQM; null = not answered. */
  sync: boolean | null;
  terminal: string;
  multiplexer: "tmux" | "screen" | "";
  /** Old/limited terminal: keep probes to DA1 and avoid private modes it may print as text. */
  legacy: boolean;
  /** Ordered dithering between palette colours (default: on for 16/8 colours). */
  dither?: boolean;
  reasons: string[];
}

export interface ProbeReplies {
  raw: string;
  answered: boolean; // DA1 arrived
  xtversion: string | null;
  da2: number[] | null;
  sgrRoundTrip: "rgb" | "indexed" | "unsupported" | null;
  getcap: Record<string, string>;
  osc4: Map<number, RGB>;
  fg: RGB | null;
  bg: RGB | null;
  kitty: boolean;
  sgrPixels: boolean;
  sync: boolean | null;
  cellPx: { w: number; h: number } | null;
}

export interface Overrides { colors?: string; glyphs?: string }

type Env = Record<string, string | undefined>;
const ESC = "\x1b", CSI = "\x1b[", ST = "\x1b\\";

const rank = (t: ColorTier) => COLOR_TIERS.length - COLOR_TIERS.indexOf(t); // truecolor 5 .. mono 1
const minColor = (a: ColorTier, b: ColorTier) => (rank(a) <= rank(b) ? a : b);
const grank = (t: GlyphTier) => GLYPH_TIERS.length - GLYPH_TIERS.indexOf(t);
const minGlyph = (a: GlyphTier, b: GlyphTier) => (grank(a) <= grank(b) ? a : b);

/** Terminals that may print unknown DCS/OSC/intermediate-byte sequences as text: only DA1 is sent. */
export function isLegacyTerm(env: Env): boolean {
  const t = env.TERM ?? "";
  return !t || /^(dumb|vt5\d|vt1\d\d|vt2\d\d|vt3\d\d|vt4\d\d|ansi|linux|cons\d+|pcansi|sun|wy\d+|adm\d+|hp\d*)(-|$)/.test(t);
}

export function localeIsUtf8(env: Env): { utf8: boolean; why: string } {
  const v = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (!v) return { utf8: true, why: "no locale set; assuming UTF-8" };
  return /utf-?8/i.test(v) ? { utf8: true, why: `locale ${v}` } : { utf8: false, why: `locale ${v} is not UTF-8` };
}

// ------------------------------------------------------------------------------------------------ probes
/** One batch of queries; DA1 last, so its reply proves every earlier reply has arrived (terminals answer in order). */
export function probeSequence(legacy: boolean, multiplexer: string): string {
  if (legacy) return `${CSI}c`;
  let s = `${CSI}?u${CSI}?1016$p${CSI}?2026$p${CSI}16t`; // kitty keyboard, SGR-pixel mouse, sync, cell size
  s += `${CSI}>0q${CSI}>c`; // XTVERSION, DA2
  if (multiplexer !== "screen") {
    s += `${CSI}38;2;1;2;3m${ESC}P$qm${ST}${CSI}0m`; // DECRQSS: does a 24-bit SGR survive?
    s += `${ESC}P+q524742;636f6c6f7273${ST}`; // XTGETTCAP RGB, colors
    for (let i = 0; i < 16; i++) s += `${ESC}]4;${i};?${ST}`;
    s += `${ESC}]10;?${ST}${ESC}]11;?${ST}`;
  }
  return s + `${CSI}c`;
}

function oscColor(spec: string): RGB | null {
  const m = /rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(spec);
  if (!m) return null;
  return [m[1], m[2], m[3]].map((h) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255)) as RGB;
}

export function parseReplies(raw: string): ProbeReplies {
  const r: ProbeReplies = {
    raw, answered: /\x1b\[\?[\d;]*c/.test(raw), xtversion: null, da2: null, sgrRoundTrip: null, getcap: {},
    osc4: new Map(), fg: null, bg: null, kitty: /\x1b\[\?\d+u/.test(raw), sgrPixels: /\x1b\[\?1016;[12]\$y/.test(raw),
    sync: null, cellPx: null,
  };
  const xv = /\x1bP>\|([^\x1b\x07]*)(\x1b\\|\x07)/.exec(raw);
  if (xv) r.xtversion = xv[1];
  const da2 = /\x1b\[>([\d;]*)c/.exec(raw);
  if (da2) r.da2 = da2[1].split(";").map((v) => parseInt(v || "0", 10));
  const rq = /\x1bP([01])\$r([^\x1b\x07]*)(\x1b\\|\x07)/.exec(raw);
  if (rq) {
    if (rq[1] === "0") r.sgrRoundTrip = "unsupported";
    else if (/38[:;]2[:;]+(\d*[:;])??1[:;]2[:;]3(\D|$)/.test(rq[2])) r.sgrRoundTrip = "rgb";
    else if (/38[:;]5[:;]\d+/.test(rq[2]) || /(^|;)3\d(;|m|$)/.test(rq[2])) r.sgrRoundTrip = "indexed";
    else r.sgrRoundTrip = "unsupported";
  }
  for (const m of raw.matchAll(/\x1bP1\+r([0-9a-fA-F]+)(?:=([0-9a-fA-F]*))?(\x1b\\|\x07)/g)) {
    const name = Buffer.from(m[1], "hex").toString("latin1");
    r.getcap[name] = m[2] ? Buffer.from(m[2], "hex").toString("latin1") : "";
  }
  for (const m of raw.matchAll(/\x1b\]4;(\d+);([^\x1b\x07]*)(\x1b\\|\x07)/g)) {
    const c = oscColor(m[2]);
    if (c) r.osc4.set(+m[1], c);
  }
  const fg = /\x1b\]10;([^\x1b\x07]*)(\x1b\\|\x07)/.exec(raw), bg = /\x1b\]11;([^\x1b\x07]*)(\x1b\\|\x07)/.exec(raw);
  if (fg) r.fg = oscColor(fg[1]);
  if (bg) r.bg = oscColor(bg[1]);
  const sync = /\x1b\[\?2026;(\d)\$y/.exec(raw);
  if (sync) r.sync = sync[1] !== "0" && sync[1] !== "4";
  const cell = /\x1b\[6;(\d+);(\d+)t/.exec(raw);
  if (cell && +cell[1] > 0 && +cell[2] > 0) r.cellPx = { w: +cell[2], h: +cell[1] };
  return r;
}

// In a freshly launched Ghostty window Bun's setRawMode can spin indefinitely
// waiting for output to drain. Keep the terminal's actual settings (including
// output processing) and restore them verbatim after the last frame.
let savedMode: string | undefined; // empty string if Bun manages raw mode
function stty(...args: string[]) {
  return spawnSync("stty", args, { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8", timeout: 1000 });
}
export function enterRawMode() {
  if (savedMode !== undefined) return;
  if (process.platform === "linux") {
    const saved = stty("-g");
    if (saved.status === 0 && saved.stdout.trim() && stty("raw", "-echo").status === 0) {
      savedMode = saved.stdout.trim();
    }
  }
  if (savedMode === undefined) {
    process.stdin.setRawMode(true);
    savedMode = "";
  }
  process.once("exit", leaveRawMode);
}
export function leaveRawMode() {
  if (savedMode === undefined) return;
  process.off("exit", leaveRawMode);
  if (savedMode) stty(savedMode);
  else process.stdin.setRawMode(false);
  savedMode = undefined;
}

/**
 * Sends the probe batch on the controlling terminal and collects replies until DA1 answers or `timeoutMs`
 * passes. Stdin must not be read by anyone else meanwhile. Leaves raw mode on and stdin paused.
 */
export async function queryTerminal(seq: string, timeoutMs: number): Promise<string> {
  enterRawMode();
  let buf = "";
  const reply = await new Promise<string>((resolve) => {
    const onData = (d: Buffer) => { buf += d.toString("latin1"); if (/\x1b\[\?[\d;]*c/.test(buf)) finish(); };
    const timer = setTimeout(() => finish(), timeoutMs);
    const finish = () => { clearTimeout(timer); process.stdin.off("data", onData); process.stdin.pause(); resolve(buf); };
    process.stdin.on("data", onData);
    process.stdin.resume();
    fs.writeSync(1, seq);
  });
  return reply;
}

// ------------------------------------------------------------------------------------------------ tables
interface Known { id: string; color: ColorTier; glyphs: GlyphTier; note?: string }

/** Identification keys are matched against XTVERSION, then TERM, then TERM_PROGRAM and env markers. */
const KNOWN: [RegExp, Known][] = [
  [/ghostty/i, { id: "ghostty", color: "truecolor", glyphs: "octant", note: "built-in octant sprites" }],
  [/kitty/i, { id: "kitty", color: "truecolor", glyphs: "octant", note: "built-in octant sprites" }],
  [/^foot/i, { id: "foot", color: "truecolor", glyphs: "legacy13", note: "draws Legacy Computing glyphs itself" }],
  [/wezterm/i, { id: "wezterm", color: "truecolor", glyphs: "legacy13", note: "Unicode 13 Legacy Computing, no octants" }],
  [/alacritty/i, { id: "alacritty", color: "truecolor", glyphs: "quadrant" }],
  [/iterm/i, { id: "iterm2", color: "truecolor", glyphs: "quadrant" }],
  [/konsole/i, { id: "konsole", color: "truecolor", glyphs: "quadrant" }],
  [/^vte|gnome-terminal|tilix|xfce4-terminal|terminator|guake/i, { id: "vte", color: "truecolor", glyphs: "quadrant" }],
  [/vscode/i, { id: "vscode", color: "truecolor", glyphs: "legacy13", note: "Unicode 13 Legacy Computing, no octants" }],
  [/windows.?terminal/i, { id: "windows-terminal", color: "truecolor", glyphs: "legacy13", note: "Unicode 13 Legacy Computing, no octants" }],
  [/contour/i, { id: "contour", color: "truecolor", glyphs: "quadrant" }],
  [/^rio/i, { id: "rio", color: "truecolor", glyphs: "quadrant" }],
  [/mintty/i, { id: "mintty", color: "truecolor", glyphs: "quadrant" }],
  [/mlterm/i, { id: "mlterm", color: "truecolor", glyphs: "quadrant" }],
  [/^st(-|$)/i, { id: "st", color: "truecolor", glyphs: "quadrant" }],
  [/putty/i, { id: "putty", color: "256", glyphs: "quadrant" }],
  [/^xterm\(/i, { id: "xterm", color: "256", glyphs: "quadrant", note: "24-bit only if DECRQSS confirms" }],
  [/apple_terminal/i, { id: "apple-terminal", color: "256", glyphs: "quadrant" }],
  [/^rxvt-unicode-256color|^urxvt.*256/i, { id: "urxvt", color: "256", glyphs: "quadrant" }],
  [/^rxvt|^urxvt/i, { id: "rxvt", color: "16", glyphs: "quadrant" }],
  [/^linux/, { id: "linux-console", color: "16", glyphs: "halfblock", note: "VGA font: ▀▄▌▐█ only; bold = bright" }],
  [/^(vt5\d|vt1\d\d|vt2\d\d|vt3\d\d|vt4\d\d|dumb|wy\d+|adm\d+)/i, { id: "vt-class", color: "mono", glyphs: "ascii" }],
  [/^(ansi|pcansi|cons\d+)/i, { id: "ansi", color: "8", glyphs: "ascii" }],
];

function lookup(key: string | undefined): Known | null {
  if (!key) return null;
  for (const [re, k] of KNOWN) if (re.test(key)) return k;
  return null;
}

interface TermInfo { colors: number; rgb: boolean }
const terminfoCache = new Map<string, TermInfo | null>();
export function terminfo(term: string | undefined): TermInfo | null {
  if (!term || !/^[\w.+-]+$/.test(term)) return null;
  if (terminfoCache.has(term)) return terminfoCache.get(term)!;
  let info: TermInfo | null = null;
  try {
    const r = spawnSync("infocmp", ["-x", "-1", term], { encoding: "utf8", timeout: 1000 });
    if (r.status === 0) {
      const c = /^\s*colors#(0x[0-9a-f]+|\d+),/im.exec(r.stdout);
      info = { colors: c ? Number(c[1]) : 0, rgb: /^\s*(RGB|Tc)[,#=]/m.test(r.stdout) || /-direct/.test(term) };
    }
  } catch {}
  terminfoCache.set(term, info);
  return info;
}

const tierForColors = (n: number): ColorTier => (n >= 1 << 24 ? "truecolor" : n >= 256 ? "256" : n >= 16 ? "16" : n >= 8 ? "8" : "mono");

export interface TmuxClient { termname: string; features: string[]; termtype: string; utf8: boolean; version: string }
export function tmuxClient(env: Env): TmuxClient | null {
  if (!env.TMUX) return null;
  try {
    const r = spawnSync("tmux", ["display-message", "-p", "#{client_termname}\t#{client_termfeatures}\t#{client_termtype}\t#{client_utf8}\t#{version}"],
      { encoding: "utf8", timeout: 1000 });
    if (r.status !== 0) return null;
    const [termname, features, termtype, utf8, version] = r.stdout.replace(/\n$/, "").split("\t");
    return { termname: termname ?? "", features: (features ?? "").split(",").filter(Boolean), termtype: termtype ?? "", utf8: utf8 === "1", version: version ?? "" };
  } catch { return null; }
}

// ------------------------------------------------------------------------------------------------ resolve
export function resolveCaps(env: Env, replies: ProbeReplies | null, o: Overrides = {}, tmux: TmuxClient | null = tmuxClient(env)): DisplayCaps {
  const reasons: string[] = [];
  const term = env.TERM ?? "";
  const multiplexer: DisplayCaps["multiplexer"] = env.TMUX ? "tmux" : env.STY || /^screen/.test(term) && !env.TMUX ? "screen" : "";
  const legacy = isLegacyTerm(env);

  // Who is drawing the glyphs? Under a multiplexer that is the multiplexer's client terminal.
  let known: Known | null = null, idFrom = "";
  const tryId = (key: string | undefined, from: string) => { if (!known && key) { const k = lookup(key); if (k) { known = k; idFrom = `${from} ${JSON.stringify(key)}`; } } };
  if (multiplexer === "tmux" && tmux) {
    tryId(tmux.termtype, "tmux client XTVERSION");
    tryId(tmux.termname, "tmux client TERM");
  }
  if (!multiplexer) {
    tryId(replies?.xtversion ?? undefined, "XTVERSION");
    tryId(term, "TERM");
    if (env.KITTY_WINDOW_ID) tryId("kitty", "KITTY_WINDOW_ID");
    if (env.GHOSTTY_RESOURCES_DIR) tryId("ghostty", "GHOSTTY_RESOURCES_DIR");
    if (env.WEZTERM_EXECUTABLE) tryId("wezterm", "WEZTERM_EXECUTABLE");
    if (env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET) tryId("alacritty", "ALACRITTY_WINDOW_ID");
    if (env.KONSOLE_VERSION) tryId("konsole", "KONSOLE_VERSION");
    if (env.WT_SESSION) tryId("windows terminal", "WT_SESSION");
    if (env.VTE_VERSION) tryId("vte", "VTE_VERSION");
    tryId(env.TERM_PROGRAM, "TERM_PROGRAM");
    const da2 = replies?.da2;
    if (da2 && da2[0] === 41) tryId(`xterm(${da2[1]})`, "DA2");
    if (da2 && da2[0] === 77) tryId("mintty", "DA2");
    if (da2 && da2[0] === 85) tryId("urxvt", "DA2");
  }
  const k = known as Known | null;
  const terminal = (multiplexer ? `${multiplexer}${tmux?.termname ? ` → ${tmux.termname}` : ""}` : "") + (k ? `${multiplexer ? " " : ""}${k.id}` : multiplexer ? "" : term || "unknown");
  if (k) reasons.push(`terminal ${k.id} (from ${idFrom})${k.note ? `: ${k.note}` : ""}`);

  // ---------------------------------------------------------------------------------------- colour
  let color: ColorTier;
  const ti = terminfo(term);
  const forced = o.colors && o.colors !== "auto" ? o.colors as ColorTier : null;
  if (forced) { color = forced; reasons.push(`colours ${color}: --colors`); }
  else if (env.NO_COLOR) { color = "mono"; reasons.push("colours mono: NO_COLOR is set"); }
  else {
    // Best positive evidence for the terminal itself.
    const ev: [ColorTier, string][] = [];
    if (replies?.sgrRoundTrip === "rgb") ev.push(["truecolor", "DECRQSS returned the 24-bit SGR intact"]);
    if (replies && "RGB" in replies.getcap) ev.push(["truecolor", "XTGETTCAP RGB"]);
    if (replies?.getcap.colors && +replies.getcap.colors > 0) ev.push([tierForColors(+replies.getcap.colors), `XTGETTCAP colors=${replies.getcap.colors}`]);
    if (!multiplexer && /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "")) ev.push(["truecolor", `COLORTERM=${env.COLORTERM}`]);
    if (k) ev.push([k.color, `known terminal ${k.id}`]);
    if (ti?.rgb) ev.push(["truecolor", `terminfo ${term} has RGB/Tc`]);
    if (ti && ti.colors) ev.push([tierForColors(ti.colors), `terminfo ${term} colors#${ti.colors}`]);
    if (/^xterm(-color)?$/.test(term) && !ti?.rgb) ev.push(["16", "TERM=xterm: aixterm bright colours are universal"]);
    ev.sort((a, b) => rank(b[0]) - rank(a[0]));
    // A known terminal outranks a generic terminfo entry; probe evidence outranks both.
    const probeEv = ev.filter((e) => /DECRQSS|XTGETTCAP|COLORTERM/.test(e[1]));
    const pick = probeEv[0] ?? ev.find((e) => e[1].startsWith("known")) ?? ev[0] ?? ["16", "no information; assuming 16 colours"];
    color = pick[0];
    reasons.push(`colours ${color}: ${pick[1]}`);
    if (replies?.sgrRoundTrip === "indexed" && rank(color) > rank("256")) { color = "256"; reasons.push("colours 256: DECRQSS mapped the 24-bit SGR to an index"); }
    // Multiplexer limits.
    if (multiplexer === "tmux") {
      if (tmux && tmux.termname) {
        // tmux re-encodes every colour for its client, so the client's features are what reaches the glass.
        const outer = terminfo(tmux.termname);
        // 24-bit reaches the client when tmux lists the RGB feature or the client's terminfo has RGB/Tc
        // (tmux reads those flags directly; they do not appear in client_termfeatures).
        color = tmux.features.includes("RGB") || outer?.rgb ? "truecolor"
          : tmux.features.includes("256") || (outer?.colors ?? 0) >= 256 ? "256" : tierForColors(outer?.colors ?? 8);
        reasons.push(`tmux client ${tmux.termname} features [${tmux.features.join(",")}] -> ${color}`);
      } else {
        const cap = ti && ti.colors >= 256 ? "256" : ti ? tierForColors(ti.colors) : "256";
        color = minColor(color, cap as ColorTier);
        reasons.push(`tmux without an attached client: capped at ${color} (24-bit needs the client's RGB feature)`);
      }
    } else if (multiplexer === "screen") {
      const cap: ColorTier = ti && ti.colors >= 256 ? "256" : "16";
      color = minColor(color, cap);
      reasons.push(`GNU screen: capped at ${color}`);
    }
  }

  // ---------------------------------------------------------------------------------------- glyphs
  let glyphs: GlyphTier;
  const g = o.glyphs && o.glyphs !== "auto" ? normalizeGlyphTier(o.glyphs) : null;
  const loc = localeIsUtf8(env);
  if (g) { glyphs = g; reasons.push(`glyphs ${glyphs}: --glyphs`); }
  else if (!loc.utf8) { glyphs = "ascii"; reasons.push(`glyphs ascii: ${loc.why}`); }
  else if (multiplexer === "tmux" && tmux && tmux.termname && !tmux.utf8) { glyphs = "ascii"; reasons.push("glyphs ascii: tmux client is not UTF-8"); }
  else {
    glyphs = k?.glyphs ?? (legacy ? "ascii" : "quadrant");
    reasons.push(`glyphs ${glyphs}: ${k ? `known terminal ${k.id}` : legacy ? `legacy TERM=${term}` : "unknown terminal; quadrant blocks are the broadly supported set"}`);
    if (multiplexer === "screen") { glyphs = minGlyph(glyphs, "quadrant"); reasons.push("GNU screen: octants capped to quadrants (width tables)"); }
  }

  // ---------------------------------------------------------------------------------------- palette
  const linux = k?.id === "linux-console";
  let palette16 = (linux ? VGA16 : XTERM16).map((c) => [...c] as RGB);
  let paletteSource: DisplayCaps["paletteSource"] = linux ? "vga" : "xterm";
  if (replies && replies.osc4.size >= 8) {
    for (const [i, c] of replies.osc4) if (i < 16) palette16[i] = c;
    paletteSource = "osc4";
    reasons.push(`palette: ${replies.osc4.size} colours read with OSC 4`);
  } else reasons.push(`palette: ${paletteSource} defaults (no OSC 4 replies)`);
  const defaultBg = replies?.bg ?? palette16[0], defaultFg = replies?.fg ?? palette16[7];
  return {
    color, glyphs, palette16, paletteSource, defaultFg, defaultBg, boldBright: linux && color === "16",
    sync: replies?.sync ?? null, terminal, multiplexer, legacy, reasons,
  };
}

/** Accepts display tiers and the Python worker's tier names (blocks|sextants|octants|full). */
export function normalizeGlyphTier(s: string): GlyphTier {
  const t = s.toLowerCase();
  if (t === "octant" || t === "octants" || t === "full") return "octant";
  if (t === "legacy13" || t === "legacy" || t === "unicode13" || t === "sextants") return "legacy13";
  if (t === "quadrant" || t === "quadrants" || t === "blocks") return "quadrant";
  if (t === "halfblock" || t === "half-block" || t === "half") return "halfblock";
  if (t === "ascii") return "ascii";
  throw new Error(`unknown glyph tier ${s} (octant|legacy13|quadrant|halfblock|ascii)`);
}

/** Display caps for headless runs (bench --sink, eval): overrides only, full capability otherwise. */
export function headlessCaps(o: Overrides = {}): DisplayCaps {
  const color = o.colors && o.colors !== "auto" ? o.colors as ColorTier : "truecolor";
  const glyphs = o.glyphs && o.glyphs !== "auto" ? normalizeGlyphTier(o.glyphs) : "octant";
  return {
    color, glyphs, palette16: XTERM16.map((c) => [...c] as RGB), paletteSource: "xterm", defaultFg: [229, 229, 229], defaultBg: [0, 0, 0],
    boldBright: false, sync: true, terminal: "sink", multiplexer: "", legacy: false, reasons: ["headless"],
  };
}

export function describeCaps(d: DisplayCaps): string {
  return `${d.glyphs}·${d.color}`;
}
