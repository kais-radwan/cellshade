#!/usr/bin/env python3
"""Replay trusted termbench exports in a POSIX terminal using only Python's standard library."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import select
import statistics
import sys
import time

BEGIN = b"\x1b[?2026h"
END = b"\x1b[0m\x1b[?2026l"
DA1 = re.compile(rb"\x1b\[\?[0-9;]*c")


def load_stream(directory, record, filename):
    if record["file"] != filename or record["frames"] != 60:
        raise ValueError("unexpected manifest entry")
    data = (directory / filename).read_bytes()
    if hashlib.sha256(data).hexdigest() != record["streamSha256"]:
        raise ValueError("stream checksum mismatch")
    parts = data.split(BEGIN)
    if parts[0] or len(parts) != 62:
        raise ValueError("expected one initial paint and 60 frames")
    frames = []
    for part in parts[1:]:
        if not part.endswith(END):
            raise ValueError("missing synchronized output end")
        # Reject graphics, OSC, other control strings and malformed UTF-8 before writing anything.
        body = part[:-len(END)].decode("utf-8")
        text = re.sub(r"\x1b\[[0-9;]{0,64}[mCHb]", "", body)
        if re.search(r"[\x00-\x1f\x7f-\x9f]", text):
            raise ValueError("unexpected terminal control")
        frames.append(BEGIN + part)
    return frames


def send(data):
    remaining = memoryview(data)
    while remaining:
        remaining = remaining[os.write(1, remaining):]


def fence():
    send(b"\x1b[c")
    deadline = time.perf_counter() + 10
    buf = b""
    while not DA1.search(buf):
        timeout = deadline - time.perf_counter()
        if timeout <= 0 or not select.select([0], [], [], timeout)[0]:
            raise RuntimeError("no DA1 reply, cannot measure terminal drain")
        chunk = os.read(0, 4096)
        if not chunk or b"\x03" in chunk:
            raise KeyboardInterrupt
        buf = (buf + chunk)[-4096:]


@contextlib.contextmanager
def terminal():
    if not os.isatty(0) or not os.isatty(1):
        raise RuntimeError("run directly in the test terminal with stdin and stdout attached")
    if os.name != "posix":
        raise RuntimeError("use a POSIX shell, e.g. WSL under Windows Terminal")
    import termios
    import tty
    mode = termios.tcgetattr(0)
    try:
        tty.setraw(0)
        send(b"\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J")
        yield
    finally:
        try:
            send(END + b"\x1b[?7h\x1b[?25h\x1b[?1049l")
        finally:
            termios.tcsetattr(0, termios.TCSADRAIN, mode)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--repeat", type=int, default=5)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    source = json.loads((args.directory / "manifest.json").read_text())
    cols, rows = map(int, source["grid"].split("x"))
    if not 1 <= args.repeat <= 100 or not 1 <= cols <= 1219 or not 1 <= rows <= 315 or len(source["results"]) != 2:
        parser.error("invalid grid, repeat count or manifest")
    report = dict(source, platform=platform.platform(), program=os.getenv("TERM_PROGRAM"), term=os.getenv("TERM"),
                  verifiedOnly=args.verify_only, fence="DA1", results=[])
    for record, filename in zip(source["results"], ("walk.ansi", "turn.ansi")):
        frames = load_stream(args.directory, record, filename)
        result = dict(record)
        if not args.verify_only:
            with terminal():
                size = os.get_terminal_size()
                if cols > size.columns or rows > size.lines:
                    raise ValueError(f"fixture needs {cols}x{rows}, available {size.columns}x{size.lines}")
                samples = []
                for _ in range(args.repeat):
                    send(frames[0])
                    fence()
                    start = time.perf_counter()
                    for i in range(1, len(frames)):
                        send(frames[i])
                    fence()
                    samples.append((time.perf_counter() - start) * 1000 / (len(frames) - 1))
                    if os.get_terminal_size() != size:
                        raise ValueError("terminal resized during replay")
                result.update(msPerFrame=statistics.median(samples), samplesMs=samples)
        report["results"].append(result)
        del frames
    output = json.dumps(report, indent=2)
    if args.out:
        args.out.write_text(output + "\n")
    print(output)


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
