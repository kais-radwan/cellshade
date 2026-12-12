"""Measure the center of every 2x4 subcell in the termbench swatch on a private Weston display."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

import numpy as np
from PIL import Image


def measure(rgb):
    green = (rgb[:, :, 1] > 205) & (rgb[:, :, 0] < 55) & (rgb[:, :, 2] < 115)
    y, x = np.nonzero(green)
    if not len(y):
        raise ValueError("swatch border absent")
    top, left = int(y.min()), int(x.min())
    height, width = int(y.max()) - top + 1, int(x.max()) - left + 1
    if height % 18 or width % 18:
        raise ValueError(f"irregular swatch border {width}x{height}")
    w, h = width // 18, height // 18
    observed = []
    for code in range(256):
        row, col = divmod(code, 16)
        value = 0
        for bit in range(8):
            sy, sx = divmod(bit, 2)
            py = top + (1 + row) * h + (2 * sy + 1) * h // 8
            px = left + (1 + col) * w + (2 * sx + 1) * w // 4
            if rgb[py, px].mean() >= 127.5:
                value |= 1 << bit
        observed.append(value)
    return dict(cellPx=f"{w}x{h}", borderRGB=rgb[top, left].tolist(),
                matched=sum(i == v for i, v in enumerate(observed)), distinct=len(set(observed)),
                halves=sum(observed[i] == i for i in (15, 240)),
                mismatches=[i for i, v in enumerate(observed) if i != v])


if __name__ == "__main__":
    if os.environ.get("TT_BENCH_CHECK_GLYPHS") != "1" or os.environ.get("WAYLAND_DISPLAY") != "tt-bench":
        raise SystemExit("run via scripts/bench-headless.sh and --check-glyphs")
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(["weston-screenshooter"], cwd=d, env={**os.environ, "HOME": d}, check=True, timeout=5)
        image, = Path(d).glob("*.png")
        print(json.dumps(measure(np.array(Image.open(image).convert("RGB")))))
