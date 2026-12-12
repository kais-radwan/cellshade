#!/usr/bin/env python3
"""Inspect interactive Rasterminal bytes on a PTY. This is a protocol check, independent of speed trials."""
import argparse
import errno
import hashlib
import json
import os
import pty
import re
import select
import subprocess
import termios
import time


def check(exe, model, term):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (80, 320))
    env = dict(os.environ, TERM=term, COLORTERM="truecolor", TERM_PROGRAM=term)
    env.pop("TMUX", None)
    env.pop("STY", None)
    if term == "xterm-kitty":
        env["KITTY_WINDOW_ID"] = "1"
    cmd = [exe, "--graphics", "blocks", "--color", "truecolor", "--pitch", "0", "--yaw", "0",
           "--lighting", "flat", "--no-ao", "--spin", model]
    data = bytearray()
    with subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=subprocess.PIPE,
                          env=env, start_new_session=True) as child:
        os.close(slave)
        sent_quit = False
        deadline = time.monotonic() + 15
        try:
            while time.monotonic() < deadline and len(data) < 8 << 20:
                if not select.select([master], [], [], 0.1)[0]:
                    if child.poll() is not None:
                        break
                    continue
                try:
                    chunk = os.read(master, 65536)
                except OSError as e:
                    if e.errno == errno.EIO:
                        break
                    raise
                if not chunk:
                    break
                data.extend(chunk)
                if not sent_quit and len(data) > 250000:
                    os.write(master, b"q")
                    sent_quit = True
            code = child.wait(timeout=2)
        finally:
            if child.poll() is None:
                child.kill()
            os.close(master)
        text = data.decode("utf-8")
        blocks = text.count("▀")
        colors = len(re.findall(r"(?:38|48);2;", text))
        forbidden = len(re.findall(r"\x1b(?:_G|P|\]1337;)|[\u0090\u009f\u009d]", text))
        if code or not blocks or not colors or forbidden:
            raise RuntimeError((code, blocks, colors, forbidden, child.stderr.read()[-250:]))
    return dict(term=term, command=cmd, bytes=len(data), halfBlocks=blocks,
                truecolor=colors, graphicsControls=forbidden, sha256=hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rasterminal")
    parser.add_argument("--model", default=".eval/assets/LittlestTokyo.glb")
    args = parser.parse_args()
    print(json.dumps([check(args.rasterminal, args.model, t) for t in ("xterm-kitty", "foot")], indent=2))
