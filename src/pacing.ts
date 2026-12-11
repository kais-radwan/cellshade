// Adaptive pacing for terminals that cannot parse ANSI as fast as frames are produced.
//
// Signal: write duty = time the ordered writer spends handing a frame to the terminal / frame period.
// TerminalSession.write resolves only once the pty accepted every byte, so a terminal that falls behind
// (stops reading its pty) shows up as long writes. Bytes/s on writes that blocked estimate its parse rate.
//
// Levels trade, in order: host diff tolerance (fewer changed cells -> fewer bytes), fps cap, 24-bit -> 256
// colours (~2.5x fewer bytes per changed cell: `38;5;n` vs `38;2;r;g;b`, and more cells repeat), then grid size.
// Degrade quickly when the terminal is saturated; recover after a calm period, doubling that period each time
// a recovery attempt fails (so a borderline terminal does not oscillate).

/** Rate control (pacing on): a per-frame colour tolerance chosen so each frame fits what the terminal drains in
 *  RC_DUTY of a frame period at its measured rate. On the octant path the bytes of a motion frame fall roughly as
 *  tolerance^-0.45 (812x179 courtyard study), so the tolerance moves by (bytes / budget)^RC_GAIN per frame (loop gain
 *  ~0.4, no oscillation), between the base tolerance and RC_MAX. Fast motion is drawn with slightly coarser colours,
 *  a still picture refines back within a few frames, and frames never queue up behind the terminal, which is what
 *  costs input latency. The levels below take over only when RC_MAX is not enough. */
const RC_DUTY = 0.5, RC_GAIN = 0.9, RC_MAX = 24;

export interface PaceLevel { fps: number; tolAdd: number; scale: number; color256: boolean }
export const PACE_LEVELS: PaceLevel[] = [
  { fps: Infinity, tolAdd: 0, scale: 1, color256: false },
  { fps: 45, tolAdd: 4, scale: 1, color256: false },
  { fps: 30, tolAdd: 8, scale: 1, color256: false },
  { fps: 30, tolAdd: 8, scale: 1, color256: true },
  { fps: 20, tolAdd: 14, scale: 1, color256: true },
  { fps: 15, tolAdd: 14, scale: 0.75, color256: true },
  { fps: 10, tolAdd: 22, scale: 0.5, color256: true },
];

export class Pacer {
  level = 0;
  duty = 0; // EMA of write time / frame period
  rate = 0; // EMA of bytes/s over writes that blocked (> 3 ms)
  rcTol = 0; // rate-control tolerance (0 until the terminal's rate is known)
  private periodEma = 0; // ms between frames, as delivered
  changes = 0;
  private lastEnd = 0;
  private lastChange = 0;
  private calmSince = 0;
  private backoff = 1500;
  private recoveredAt = 0;
  private hi: number;
  /** Visible for tests/HUD: why the last change happened. */
  note = "";

  constructor(private baseFps: number, private baseTol: number, readonly enabled: boolean, sync: boolean, private maxLevel = PACE_LEVELS.length - 1) {
    // Without synchronized output every long write is visible as tearing: react earlier.
    this.hi = sync ? 0.65 : 0.5;
  }

  get fps() { return Math.min(this.baseFps, PACE_LEVELS[this.level].fps); }
  get tolerance() { return Math.max(this.baseTol + PACE_LEVELS[this.level].tolAdd, Math.round(this.rcTol)); }
  get scale() { return PACE_LEVELS[this.level].scale; }
  get color256() { return PACE_LEVELS[this.level].color256; }

  /** A frame of `bytes` took `writeMs` to hand over and finished at `end` (ms). True when the level changed. */
  onFrame(bytes: number, writeMs: number, end: number): boolean {
    const period = this.lastEnd ? Math.max(1, end - this.lastEnd) : Math.max(1, writeMs);
    this.lastEnd = end;
    const d = Math.min(1, writeMs / period);
    this.periodEma = this.periodEma ? this.periodEma * 0.9 + period * 0.1 : period;
    this.duty = this.duty * 0.85 + d * 0.15;
    if (writeMs > 3 && bytes > 4096) { const r = bytes / (writeMs / 1000); this.rate = this.rate ? this.rate * 0.8 + r * 0.2 : r; }
    if (!this.enabled) return false;
    if (this.rate > 0) {
      // budget over the frame interval actually achieved (other stages may hold fps below the cap; the writer then has
      // more room per frame), never below the cap's interval
      const frameMs = Math.max(1000 / this.fps, Math.min(this.periodEma, 100)), budget = (this.rate * RC_DUTY * frameMs) / 1000;
      // a sizeable frame went through with time to spare: the terminal may be faster than measured, probe upwards
      if (writeMs < 0.2 * frameMs && bytes > 0.7 * budget) this.rate *= 1.03;
      const cur = Math.max(this.rcTol, this.baseTol, 0.5);
      this.rcTol = Math.min(RC_MAX, Math.max(this.baseTol, cur * Math.pow(Math.max(bytes, 1) / budget, RC_GAIN)));
    }
    // With rate control running, the levels (fps cap, 256 colours, smaller grid) are the fallback once it is maxed out.
    const rcActive = this.rate > 0, rcSaturated = rcActive && this.rcTol >= RC_MAX - 0.5;
    if (this.duty > this.hi && (!rcActive || rcSaturated) && end - this.lastChange > 500 && this.level < this.maxLevel) {
      if (this.recoveredAt && end - this.recoveredAt < 4000) this.backoff = Math.min(30000, this.backoff * 2);
      this.recoveredAt = 0;
      return this.set(this.level + 1, end, `duty ${this.duty.toFixed(2)}`);
    }
    if (this.duty < 0.3 || (rcActive && this.rcTol < RC_MAX * 0.6)) {
      this.calmSince ||= end;
      if (this.level > 0 && end - this.calmSince > this.backoff && end - this.lastChange > this.backoff) {
        this.recoveredAt = end;
        return this.set(this.level - 1, end, `calm ${((end - this.calmSince) / 1000).toFixed(1)}s`);
      }
    } else this.calmSince = 0;
    return false;
  }

  private set(level: number, now: number, why: string) {
    this.level = level;
    this.lastChange = now;
    this.calmSince = 0;
    this.changes++;
    this.note = why;
    return true;
  }

  describe(): string {
    const r = this.rate ? ` ${this.rate >= 1e6 ? (this.rate / 1e6).toFixed(1) + "MB" : (this.rate / 1e3).toFixed(0) + "KB"}/s` : "";
    if (!this.enabled) return `pace off${r}`;
    const l = PACE_LEVELS[this.level];
    const tol = this.rcTol > this.baseTol + 0.5 ? ` tol${Math.round(this.rcTol)}` : "";
    return this.level === 0 ? `pace ok${r}${tol}` : `pace L${this.level} ≤${l.fps}fps tol${this.tolerance}${l.color256 ? " 256c" : ""}${l.scale < 1 ? ` ${Math.round(l.scale * 100)}%grid` : ""}${r}`;
  }
}
