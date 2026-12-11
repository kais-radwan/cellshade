#!/usr/bin/env python3
"""End-to-end check of the interactive demo inside a pseudo-terminal.

Plays a terminal (PROFILE env var, default `kitty`): answers (or ignores) the capability probes, sends key
events (kitty protocol or legacy bytes with autorepeat) and mouse drags, resizes the window, quits, and models
the screen from the raw byte stream (CUP/CHA/CUF/CUD/CR/LF/REP/SGR incl. 256/16/8 colours and bold-bright/ED,
DCS/OSC strings skipped). Screens are rasterised with the Aniterm glyph masks into PNGs, and the stream is
checked for forbidden graphics protocols, colour/glyph tier violations and terminal-state restoration.

Env: CELL=WxH cell size in px reported to probes (default 10x24); RESIZE=CxR and CELL2=WxH for the resize step
(default 110x32, cell unchanged) -- e.g. a font-size change: RESIZE=140x40 CELL2=3x7 after starting at CELL=10x24.

Profiles:
  kitty     ghostty-like: truecolor, octants, kitty keyboard, SGR-pixel mouse, ?2026, answers every probe
  xterm256  TERM=xterm-256color, answers only DA1 and DECRQM (?2026 not supported), no truecolor evidence
  linux     TERM=linux console: answers nothing, VGA 16-colour palette, bold = bright, legacy keys, no mouse
  vt100     TERM=vt100, LANG=C: answers DA1 only, monochrome, 7-bit ASCII only
  slow      kitty, but the terminal drains the pty at RATE bytes/s (default 200000) to exercise pacing;
            SCENARIO=pace runs slow for SLOW_S seconds, then fast, and records the pacing levels

usage: PROFILE=linux .venv/bin/python tools/pty_check.py OUT_DIR -- bun src/cli.ts demo --backend half-block
"""

import copy
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

import numpy as np
from PIL import Image, ImageDraw

from aniterm.glyphs import ALPHA_MASKS, CELL_H, CELL_W, INDEX

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def project_glyph_masks():
    """Coverage masks for the project's glyph table (tools/glyphs/masks-8x16.npy, index = glyph index), resampled
    to Aniterm's cell size: fallback for characters Aniterm's table does not have (box lines, wedges, stripes)."""
    try:
        src = open(os.path.join(ROOT, "src/backends/glyph-table.ts"), encoding="utf-8").read()
        extra = json.loads(re.search(r"EXTRA_CHARS: readonly string\[\] = (\[.*?\]);", src, re.S).group(1))
        masks = np.load(os.path.join(ROOT, "tools/glyphs/masks-8x16.npy")).astype(np.float32)
    except (OSError, AttributeError, ValueError):
        return {}
    out = {}
    for g, ch in enumerate(extra):
        m = masks[256 + g]
        ys = (np.arange(CELL_H) + 0.5) * m.shape[0] / CELL_H
        xs = (np.arange(CELL_W) + 0.5) * m.shape[1] / CELL_W
        out[ch] = m[ys.astype(int)][:, xs.astype(int)]
    return out


EXTRA_MASKS = project_glyph_masks()

CSI_RE = re.compile(rb"\x1b\[([<>?=]?)([\d;:]*)([ -/]*)([@-~])")
STR_RE = re.compile(rb"\x1b[P\]_^X].*?(\x07|\x1b\\)", re.S)

XTERM16 = [(0, 0, 0), (205, 0, 0), (0, 205, 0), (205, 205, 0), (0, 0, 238), (205, 0, 205), (0, 205, 205), (229, 229, 229),
           (127, 127, 127), (255, 0, 0), (0, 255, 0), (255, 255, 0), (92, 92, 255), (255, 0, 255), (0, 255, 255), (255, 255, 255)]
VGA16 = [(0, 0, 0), (170, 0, 0), (0, 170, 0), (170, 85, 0), (0, 0, 170), (170, 0, 170), (0, 170, 170), (170, 170, 170),
         (85, 85, 85), (255, 85, 85), (85, 255, 85), (255, 255, 85), (85, 85, 255), (255, 85, 255), (85, 255, 255), (255, 255, 255)]
CUBE = [0, 95, 135, 175, 215, 255]


def xterm256(i, base16):
    if i < 16:
        return base16[i]
    if i < 232:
        k = i - 16
        return (CUBE[k // 36], CUBE[(k // 6) % 6], CUBE[k % 6])
    v = 8 + 10 * (i - 232)
    return (v, v, v)


class Screen:
    def __init__(self, cols, rows, palette=XTERM16, bold_bright=False):
        self.palette, self.bold_bright = palette, bold_bright
        self.resize(cols, rows)
        self.dfg, self.dbg = palette[7], palette[0]
        self.reset_attrs()
        self.last = " "
        self.text_buf = b""
        self.stats = {"sgr_truecolor": 0, "sgr_256": 0, "sgr_16": 0, "sgr_bold": 0}

    def reset_attrs(self):
        self.fgi, self.bgi, self.bold, self.rev = None, None, False, False  # index (int), rgb (tuple) or None
        self.fg, self.bg = self.dfg, self.dbg

    def resolve(self):
        def col(v, default, fg):
            if v is None:
                return default
            if isinstance(v, tuple):
                return v
            if fg and self.bold_bright and self.bold and v < 8:
                v += 8
            return xterm256(v, self.palette)
        self.fg, self.bg = col(self.fgi, self.dfg, True), col(self.bgi, self.dbg, False)

    def resize(self, cols, rows):
        self.cols, self.rows = cols, rows
        self.chars = [[" "] * cols for _ in range(rows)]
        self.fgs = np.zeros((rows, cols, 3), np.uint8)
        self.bgs = np.zeros((rows, cols, 3), np.uint8)
        self.r = self.c = 0

    def put(self, ch):
        if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
            f, b = (self.bg, self.fg) if self.rev else (self.fg, self.bg)
            self.chars[self.r][self.c] = ch
            self.fgs[self.r, self.c] = f
            self.bgs[self.r, self.c] = b
        self.last = ch
        self.c = min(self.c + 1, self.cols - 1) if self.c < self.cols - 1 else self.cols - 1  # autowrap off

    def sgr(self, params):
        codes = [int(p) if p else 0 for p in params.replace(":", ";").split(";")] if params else [0]
        i = 0
        st = self.stats
        while i < len(codes):
            k = codes[i]
            if k == 0:
                self.reset_attrs()
            elif k == 1:
                self.bold = True
                st["sgr_bold"] += 1
            elif k == 22:
                self.bold = False
            elif k == 7:
                self.rev = True
            elif k == 27:
                self.rev = False
            elif k in (38, 48) and i + 4 < len(codes) and codes[i + 1] == 2:
                col = tuple(codes[i + 2:i + 5])
                if k == 38:
                    self.fgi = col
                else:
                    self.bgi = col
                st["sgr_truecolor"] += 1
                i += 4
            elif k in (38, 48) and i + 2 < len(codes) and codes[i + 1] == 5:
                if k == 38:
                    self.fgi = codes[i + 2]
                else:
                    self.bgi = codes[i + 2]
                st["sgr_256"] += 1
                i += 2
            elif 30 <= k <= 37:
                self.fgi = k - 30
                st["sgr_16"] += 1
            elif 40 <= k <= 47:
                self.bgi = k - 40
                st["sgr_16"] += 1
            elif 90 <= k <= 97:
                self.fgi = k - 90 + 8
                st["sgr_16"] += 1
            elif 100 <= k <= 107:
                self.bgi = k - 100 + 8
                st["sgr_16"] += 1
            elif k == 39:
                self.fgi = None
            elif k == 49:
                self.bgi = None
            i += 1
        self.resolve()

    def feed(self, data):
        data = self.text_buf + data
        self.text_buf = b""
        i = 0
        n = len(data)
        while i < n:
            b = data[i]
            if b == 0x1B and i + 1 < n and data[i + 1] in b"P]_^X":
                m = STR_RE.match(data, i)
                if not m:
                    if n - i < 8192:
                        self.text_buf = data[i:]
                        return
                    i += 2
                    continue
                i = m.end()
                continue
            if b == 0x1B and i + 1 < n and data[i + 1] in b"78":  # DECSC/DECRC
                if data[i + 1] == 0x37:
                    self.saved = (self.r, self.c)
                else:
                    self.r, self.c = getattr(self, "saved", (0, 0))
                i += 2
                continue
            if b == 0x1B:
                m = CSI_RE.match(data, i)
                if not m:
                    if n - i < 256:  # an unfinished CSI (a combined fg+bg truecolor SGR is up to 36 bytes)
                        self.text_buf = data[i:]
                        return
                    i += 1
                    continue
                prefix, params, inter, final = m.group(1), m.group(2).decode(), m.group(3), m.group(4)
                i = m.end()
                if prefix or inter:
                    continue  # private modes, kitty keyboard, sync updates, DECRQM
                nums = [int(p) if p else 0 for p in params.split(";")] if params else []
                one = (nums[0] or 1) if nums else 1
                if final == b"H":
                    self.r = (nums[0] if nums and nums[0] else 1) - 1
                    self.c = (nums[1] if len(nums) > 1 and nums[1] else 1) - 1
                elif final == b"G":
                    self.c = one - 1
                elif final == b"A":
                    self.r = max(0, self.r - one)
                elif final == b"C":
                    self.c = min(self.cols - 1, self.c + one)
                elif final == b"B":
                    self.r = min(self.rows - 1, self.r + one)
                elif final == b"b":
                    for _ in range(one):
                        self.put(self.last)
                elif final == b"m":
                    self.sgr(params)
                elif final == b"J" and nums and nums[0] == 2:
                    self.resize(self.cols, self.rows)
                continue
            if b == 0x0D:
                self.c = 0
                i += 1
                continue
            if b == 0x0A:
                self.r = min(self.rows - 1, self.r + 1)
                i += 1
                continue
            if b < 0x20:
                i += 1
                continue
            ln = 1 if b < 0x80 else 2 if b < 0xE0 else 3 if b < 0xF0 else 4
            if i + ln > n:
                self.text_buf = data[i:]
                return
            self.put(data[i:i + ln].decode("utf-8", "replace"))
            i += ln

    def png(self, path, scale=2):
        img = np.zeros((self.rows * CELL_H, self.cols * CELL_W, 3), np.float32)
        unknown = []
        for r in range(self.rows):
            for c in range(self.cols):
                ch = self.chars[r][c]
                g = INDEX.get(ch)
                f, b = self.fgs[r, c].astype(np.float32), self.bgs[r, c].astype(np.float32)
                if g is not None:
                    m = ALPHA_MASKS[g][..., None]
                elif ch in EXTRA_MASKS:
                    m = EXTRA_MASKS[ch][..., None]
                else:
                    unknown.append((r, c, ch))
                    m = np.zeros((CELL_H, CELL_W, 1), np.float32)
                img[r * CELL_H:(r + 1) * CELL_H, c * CELL_W:(c + 1) * CELL_W] = m * f + (1 - m) * b
        im = Image.fromarray(img.clip(0, 255).astype(np.uint8)).resize(
            (self.cols * CELL_W * scale, self.rows * CELL_H * scale), Image.NEAREST)
        d = ImageDraw.Draw(im)
        for r, c, ch in unknown:  # HUD text and anything outside the glyph table
            d.text((c * CELL_W * scale, r * CELL_H * scale), ch, fill=tuple(int(v) for v in self.fgs[r, c]))
        im.save(path)


CLEAN_ENV = ("COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERMINFO", "TERMINAL", "KITTY_WINDOW_ID", "KITTY_PID",
             "GHOSTTY_RESOURCES_DIR", "GHOSTTY_BIN_DIR", "GHOSTTY_SHELL_FEATURES", "WEZTERM_EXECUTABLE", "ALACRITTY_WINDOW_ID",
             "ALACRITTY_SOCKET", "KONSOLE_VERSION", "VTE_VERSION", "WT_SESSION", "TMUX", "TMUX_PANE", "STY", "NO_COLOR",
             "LC_ALL", "LC_CTYPE")

PROFILES = {
    "kitty": dict(env=dict(TERM="xterm-ghostty", COLORTERM="truecolor", TERM_PROGRAM="ghostty", LANG="en_US.UTF-8"),
                  answer="kitty", palette=XTERM16, keys="kitty", mouse="pixel"),
    "xterm256": dict(env=dict(TERM="xterm-256color", LANG="en_US.UTF-8"), answer="xterm256", palette=XTERM16, keys="legacy",
                     mouse="cell"),
    "linux": dict(env=dict(TERM="linux", LANG="en_US.UTF-8"), answer=None, palette=VGA16, keys="legacy", mouse=None,
                  bold_bright=True),
    "vt100": dict(env=dict(TERM="vt100", LANG="C"), answer="vt100", palette=XTERM16, keys="legacy", mouse=None),
    "slow": dict(env=dict(TERM="xterm-ghostty", COLORTERM="truecolor", TERM_PROGRAM="ghostty", LANG="en_US.UTF-8"),
                 answer="kitty", palette=XTERM16, keys="kitty", mouse="pixel", rate=float(os.environ.get("RATE", "200000"))),
}


CELL = [os.environ.get("CELL", "10x24")]  # cell size in px the terminal reports; CELL2 = after the resize step


def cell_reply():
    w, h = CELL[0].split("x")
    return f"\x1b[6;{h};{w}t".encode()


def answer(kind, data):
    """Replies a terminal of this kind would send for the probes found in `data` (in order, DA1 last)."""
    out = b""
    if kind == "kitty":
        if b"\x1b[?u" in data:
            out += b"\x1b[?0u\x1b[?1016;2$y\x1b[?2026;2$y" + cell_reply()
        elif b"\x1b[16t" in data:  # re-query after SIGWINCH (font-size changes alter the cell size)
            out += cell_reply()
        if b"\x1b[>0q" in data:
            out += b"\x1bP>|ghostty 1.2.0\x1b\\"
        if b"\x1bP$qm" in data:
            out += b"\x1bP1$r0;38:2::1:2:3m\x1b\\"
    elif kind == "xterm256":
        if b"\x1b[?2026$p" in data:
            out += b"\x1b[?2026;0$y"
    if b"\x1b[c" in data and kind:
        out += {"kitty": b"\x1b[?62;22c", "xterm256": b"\x1b[?64;1;2;6;9;15;18;21;22c", "vt100": b"\x1b[?1;2c"}[kind]
    return out


def render_capture(src, dst, cols, rows):
    """Rasterise `tmux capture-pane -p -e` output (SGR + text lines) with the same screen model."""
    screen = Screen(cols, rows)
    screen.feed(open(src, "rb").read().replace(b"\n", b"\r\n"))
    screen.png(dst)
    print(json.dumps({"png": dst, "sgr": screen.stats}))


def main():
    if sys.argv[1] == "--render":  # --render CAPTURE.txt OUT.png COLS ROWS
        return render_capture(sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
    out_dir = sys.argv[1]
    cmd = sys.argv[sys.argv.index("--") + 1:]
    os.makedirs(out_dir, exist_ok=True)
    pname = os.environ.get("PROFILE", "kitty")
    prof = PROFILES[pname]
    scenario = os.environ.get("SCENARIO", "full")
    cols, rows = (150, 90) if os.environ.get("MODE") == "doctor" else (140, 40)  # the model does not scroll
    pid, fd = pty.fork()
    if pid == 0:
        for k in CLEAN_ENV:
            os.environ.pop(k, None)
        os.environ.update(prof["env"])
        os.execvp(cmd[0], cmd)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(pid, signal.SIGWINCH)
    screen = Screen(cols, rows, prof["palette"], prof.get("bold_bright", False))
    raw = bytearray()
    report = {"profile": pname, "cmd": " ".join(cmd), "events": []}
    t_start = time.time()
    rate = [prof.get("rate")]  # bytes/s the "terminal" parses; None = as fast as Python can
    budget = [0.0]
    last_t = [time.time()]
    stamps = []  # (t, total bytes) for throughput
    parse = [True]  # False: drain only (the Python screen model parses ~0.5-3 MB/s; a real terminal is faster)

    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.01)
            if not r:
                continue
            want = 1 << 16
            if rate[0]:
                t = time.time()
                budget[0] = min(budget[0] + (t - last_t[0]) * rate[0], 8192.0)
                last_t[0] = t
                if budget[0] < 1024:
                    time.sleep(0.002)
                    continue
                want = int(budget[0])
            try:
                data = os.read(fd, want)
            except OSError:
                return False
            if not data:
                return False
            if rate[0]:
                budget[0] -= len(data)
            raw.extend(data)
            stamps.append((time.time(), len(raw)))
            a = answer(prof["answer"], data)
            if a:
                os.write(fd, a)
            if parse[0]:
                screen.feed(data)
        return True

    def send(b, note):
        os.write(fd, b)
        report["events"].append([round(time.time() - t_start, 2), note])

    def hold_key(ch, seconds):
        """Hold a key: kitty press/release, or legacy byte + OS autorepeat (500 ms delay, 33 ms interval)."""
        if prof["keys"] == "kitty":
            send(f"\x1b[{ord(ch)}u".encode(), f"{ch} press (kitty)")
            pump(seconds)
            send(f"\x1b[{ord(ch)};1:3u".encode(), f"{ch} release")
            return
        send(ch.encode(), f"{ch} press (legacy)")
        pump(0.5)
        t_end = time.time() + seconds - 0.5
        while time.time() < t_end:
            os.write(fd, ch.encode())
            pump(0.033)
        report["events"].append([round(time.time() - t_start, 2), f"{ch} autorepeat stops"])

    if os.environ.get("MODE") == "doctor":  # run to completion (doctor exits by itself), screenshot the swatch
        pump(float(os.environ.get("STARTUP", "20")))
        screen.png(f"{out_dir}/doctor.png")
        print(json.dumps({"profile": pname, "sgr": screen.stats, "non_ascii_bytes": sum(1 for b in raw if b >= 0x80),
                          "text": "\n".join("".join(r).rstrip() for r in screen.chars if "".join(r).strip())[:3000]}, indent=1))
        return
    pump(float(os.environ.get("STARTUP", "8")))
    if os.environ.get("MODE") == "compare":  # cycle backends with `b`, one screenshot each
        for k in range(int(os.environ.get("N", "3"))):
            screen.png(f"{out_dir}/compare-{k}.png")
            send(b"\x1b[98u" if prof["keys"] == "kitty" else b"b", "b press")
            if prof["keys"] == "kitty":
                send(b"\x1b[98;1:3u", "b release")
            pump(float(os.environ.get("STARTUP", "8")))
        send(b"\x1b[113u" if prof["keys"] == "kitty" else b"q", "q press")
        pump(5)
        print(json.dumps({"events": report["events"], "tail": bytes(raw[-300:]).decode("utf-8", "replace")}))
        return

    if scenario == "pace":
        # Slow terminal for SLOW_S seconds, then a fast one: pacing should degrade, then recover.
        slow_s = float(os.environ.get("SLOW_S", "6"))
        b0, t0 = len(raw), time.time()
        pump(slow_s)
        report["slow_phase_bytes_per_s"] = round((len(raw) - b0) / (time.time() - t0))
        report["hud_slow"] = "".join(screen.chars[screen.rows - 1]).strip()
        shot_slow = copy.deepcopy(screen)  # rendered after the run: a PNG now would stall the reader
        rate[0] = None
        parse[0] = False
        b0, t0 = len(raw), time.time()
        pump(float(os.environ.get("FAST_S", "6")))
        report["fast_phase_bytes_per_s"] = round((len(raw) - b0) / (time.time() - t0))
        parse[0] = True
        send(b"\x1b[114u", "r press (full repaint, so the screen model is complete again)")
        send(b"\x1b[114;1:3u", "r release")
        pump(1.0)
        report["hud_fast"] = "".join(screen.chars[screen.rows - 1]).strip()
        shot_slow.png(f"{out_dir}/1-slow.png")
        screen.png(f"{out_dir}/2-fast.png")
    else:
        b0 = len(raw)
        pump(2)
        report["bytes_per_s_idle_camera"] = (len(raw) - b0) / 2
        report["hud"] = "".join(screen.chars[screen.rows - 1]).strip()
        screen.png(f"{out_dir}/1-start.png")

        hold_key("w", 1.6)
        pump(0.6)
        screen.png(f"{out_dir}/2-after-walk.png")

        if prof["mouse"]:
            # Mouse drag to the right: press, motion with button held, release (pixel or cell coordinates).
            px = prof["mouse"] == "pixel"
            x0, y0, step = (400, 300, 25) if px else (40, 20, 3)
            send(f"\x1b[<0;{x0};{y0}M".encode(), "mouse press")
            for k in range(12):
                send(f"\x1b[<32;{x0 + step * (k + 1)};{y0}M".encode(), "drag")
                pump(0.04)
            send(f"\x1b[<0;{x0 + step * 12};{y0}m".encode(), "mouse release")
        else:
            for k in range(10):  # no mouse: look with the arrow keys (legacy CSI C)
                send(b"\x1b[C", "right arrow")
                pump(0.05)
        pump(1.0)
        screen.png(f"{out_dir}/3-after-look.png")

        cols2, rows2 = (int(v) for v in os.environ.get("RESIZE", "110x32").split("x"))
        CELL[0] = os.environ.get("CELL2", CELL[0])  # a font-size change: new grid and new cell size together
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows2, cols2, 0, 0))
        os.kill(pid, signal.SIGWINCH)
        report["events"].append([round(time.time() - t_start, 2), f"resize to {cols2}x{rows2}"])
        screen.resize(cols2, rows2)
        pump(2.5)
        screen.png(f"{out_dir}/4-after-resize.png")

    send(b"\x1b[113u" if prof["keys"] == "kitty" else b"q", "q press")
    rate[0] = None
    alive = pump(5)
    try:
        _, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        status = 0
    tail = bytes(raw[-600:])
    body = bytes(raw)
    # Characters drawn by frames (everything except the probe batch and the HUD row is picture).
    text = body.decode("utf-8", "replace")
    report.update(
        exited=not alive,
        restored_alt_screen=b"\x1b[?1049l" in tail,
        restored_cursor=b"\x1b[?25h" in tail,
        popped_kitty_keyboard=b"\x1b[<u" in tail,
        raw_bytes=len(raw),
        forbidden_graphics=bool(re.search(rb"\x1bP[0-9;]*q|\x1b_G|\x1b\]1337;File", body)),
        sgr=screen.stats,
        non_ascii_bytes=sum(1 for b in body if b >= 0x80),
        octant_chars=sum(1 for ch in text if 0x1CD00 <= ord(ch) <= 0x1CDFF or 0x1CEA0 <= ord(ch) <= 0x1CEAF or 0x1FB82 <= ord(ch) <= 0x1FBE7),
        quadrant_chars=sum(1 for ch in text if ord(ch) in (0x2596, 0x2597, 0x2598, 0x2599, 0x259A, 0x259B, 0x259C, 0x259D, 0x259E, 0x259F)),
        halfblock_chars=sum(1 for ch in text if ord(ch) in (0x2580, 0x2584, 0x2588, 0x258C, 0x2590)),
        sync_brackets=body.count(b"\x1b[?2026h"),
        final_message=re.sub(r"\x1b\[[^A-Za-z]*[A-Za-z]", "", tail.decode("utf-8", "replace")).strip()[-400:],
    )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
