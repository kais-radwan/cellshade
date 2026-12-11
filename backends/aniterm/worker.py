#!/usr/bin/env python3
"""three-terminal glyph worker: externally rendered RGBA frames in, Aniterm ANSI diff bytes out.

No video file, decoder, audio or ffmpeg is involved. The host streams frames over stdin and writes the
returned bytes to the terminal itself (single writer). Two backends share the pinned upstream code:

  aniterm    GlyphNet v3.2 (neural reranker + temporal state) via upstream make_renderer()
  glyph-fit  deterministic exact Oklab least-squares glyph/colour fit (upstream baselines solver)

Both encode with the upstream C ANSI diff encoder (DiffWriter.encode), so byte costs are comparable.

Protocol: see src/protocol.ts (24-byte little-endian headers, magic 'TTW1').
"""

import argparse
import json
import os
import struct
import sys
import time
import traceback

# Protocol output goes to a private dup of the original stdout; fd 1 is pointed at stderr so stray prints
# from upstream code can never corrupt the binary stream.
_PROTO_FD = os.dup(1)
os.dup2(2, 1)
sys.stdout = sys.stderr

import numpy as np  # noqa: E402
import torch  # noqa: E402

MAGIC = 0x31575454
HDR_IN = struct.Struct("<IB3xIHHHHI")
HDR_OUT = struct.Struct("<IB3xIffI")
IN_FRAME, IN_RESET, IN_QUIT = 1, 2, 4
OUT_FRAME, OUT_READY, OUT_ERROR = 1, 2, 3
MAX_PAYLOAD = 4096 * 2304 * 4


def write_all(data):
    view = memoryview(data)
    while view:
        n = os.write(_PROTO_FD, view)
        view = view[n:]


def send(kind, frame_id=0, render_ms=0.0, encode_ms=0.0, payload=b""):
    write_all(HDR_OUT.pack(MAGIC, kind, frame_id, render_ms, encode_ms, len(payload)) + bytes(payload))


def read_exact(stream, buf, n):
    view = memoryview(buf)[:n]
    got = 0
    while got < n:
        k = stream.readinto(view[got:])
        if not k:
            raise EOFError
        got += k
    return view


class GlyphFit:
    """Deterministic per-cell best fit over the tier's glyph vocabulary (no weights, no history)."""

    name = "glyph-fit"

    def __init__(self, n_glyphs):
        from aniterm.soft_render import glyph_masks

        self.masks = glyph_masks("cpu", alpha=True)[:n_glyphs].contiguous()
        self.net = None

    def __call__(self, image):
        # Same math as upstream baselines.exact_cells (oklab=True, alpha=True), restricted to the tier's glyphs;
        # called through soft_render directly because baselines.py imports pyte at module level.
        from aniterm.cells import Cells, to_uint8
        from aniterm.soft_render import glyph_solve_oklab, to_blocks

        with torch.no_grad():
            img = torch.from_numpy(image[None]).to(torch.float32)
            fg, bg, errors, _, _ = glyph_solve_oklab(to_blocks((img / 255.0).clamp(0.0, 1.0)), self.masks)
            glyph = errors[0].argmin(-1)
            index = glyph[..., None, None].expand(*glyph.shape, 1, 3)
            pick = lambda t: to_uint8((t[0] * 255.0).gather(2, index)[:, :, 0].numpy())  # noqa: E731
            return Cells(glyph.numpy(), pick(fg), pick(bg))

    def reset(self):
        pass


def build_backend(args):
    from aniterm.glyphs import GLYPH_TIERS

    tier = args.glyphs
    if args.backend == "glyph-fit":
        return GlyphFit(len(GLYPH_TIERS[tier])), {"device": "cpu", "glyph_tier": tier}
    from aniterm.play import make_renderer

    r = make_renderer(args.net, glyph_tier=tier, keep_bias=args.keep_bias)
    device = "cuda" if type(r).__name__ == "GraphRenderer" else str(next(r.net.parameters()).device)
    return r, {"device": device, "renderer": type(r).__name__, "glyph_tier": getattr(r, "glyph_tier", tier)}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--backend", choices=["aniterm", "glyph-fit"], default="aniterm")
    p.add_argument("--net", default="v3.2")
    p.add_argument("--glyphs", choices=["blocks", "sextants", "octants", "full"], default="octants")
    p.add_argument("--tolerance", type=int, default=2)
    p.add_argument("--keep-bias", type=float, default=0.0)
    p.add_argument("--threads", type=int, default=4)
    p.add_argument("--selftest", default=None, help="COLSxROWS: render synthetic frames and print timings")
    args = p.parse_args()

    from aniterm.ansi import DiffWriter, tables_for_net
    from aniterm.cells import Cells
    from aniterm.glyphs import CELL_H, CELL_W

    t_load = time.perf_counter()
    backend, info = build_backend(args)
    torch.set_num_threads(max(1, args.threads))
    tables = tables_for_net(getattr(backend, "net", None))
    info.update(backend=args.backend, net=args.net if args.backend == "aniterm" else None,
                tolerance=args.tolerance, threads=torch.get_num_threads(), cell=[CELL_W, CELL_H],
                load_ms=round((time.perf_counter() - t_load) * 1e3, 1), torch=torch.__version__,
                cuda=torch.cuda.is_available())

    state = {"writer": None, "shape": None, "origin": None}

    def writer_for(rows, cols, top, left):
        if state["shape"] != (rows, cols) or state["origin"] != (top, left) or state["writer"] is None:
            state["writer"] = DiffWriter(-1, rows, cols, top=top, left=left, tolerance=args.tolerance,
                                         perceptual=True, custom_tables=tables)
            state["shape"], state["origin"] = (rows, cols), (top, left)
            backend.reset()
        return state["writer"]

    def render_one(rgb, top, left):
        rows, cols = rgb.shape[0] // CELL_H, rgb.shape[1] // CELL_W
        w = writer_for(rows, cols, top, left)
        # Closed loop, as upstream play.py does: feed the tolerance-snapped cells the terminal actually shows.
        if w.prev is not None and hasattr(backend, "sync_shown"):
            backend.sync_shown(Cells(*w.prev))
        t0 = time.perf_counter()
        cells = backend(rgb)
        t1 = time.perf_counter()
        size = w.encode(cells)
        t2 = time.perf_counter()
        return memoryview(w.buffer)[:size], (t1 - t0) * 1e3, (t2 - t1) * 1e3

    if args.selftest:
        cols, rows = (int(v) for v in args.selftest.lower().split("x"))
        h, w = rows * CELL_H, cols * CELL_W
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        times, sizes = [], []
        for i in range(40):
            ph = i * 0.15
            img = np.stack([
                127 + 127 * np.sin(xx / 37 + ph), 127 + 127 * np.sin(yy / 23 - ph), 127 + 127 * np.sin((xx + yy) / 51 + ph * 2)
            ], -1).astype(np.uint8)
            out, rms, ems = render_one(img, 0, 0)
            if i >= 5:
                times.append((rms, ems))
                sizes.append(len(out))
        t = np.array(times)
        print(json.dumps({**info, "grid": f"{cols}x{rows}", "canvas": f"{w}x{h}",
                          "render_ms_p50": round(float(np.median(t[:, 0])), 2),
                          "render_ms_p95": round(float(np.percentile(t[:, 0], 95)), 2),
                          "encode_ms_p50": round(float(np.median(t[:, 1])), 3),
                          "kb_per_frame": round(float(np.mean(sizes)) / 1024, 1)}), file=sys.stderr)
        return

    send(OUT_READY, payload=json.dumps(info).encode())
    stdin = sys.stdin.buffer
    hdr = bytearray(HDR_IN.size)
    payload = bytearray(MAX_PAYLOAD)
    while True:
        try:
            magic, kind, frame_id, width, height, top, left, plen = HDR_IN.unpack(read_exact(stdin, hdr, HDR_IN.size))
            if magic != MAGIC or plen > MAX_PAYLOAD:
                raise ValueError(f"bad worker header (magic={magic:#x}, len={plen})")
            data = read_exact(stdin, payload, plen) if plen else None
        except EOFError:
            return
        try:
            if kind == IN_QUIT:
                return
            if kind == IN_RESET:
                backend.reset()
                state["writer"] = None
                continue
            if kind != IN_FRAME:
                raise ValueError(f"unknown message type {kind}")
            if width % CELL_W or height % CELL_H or plen != width * height * 4:
                raise ValueError(f"frame {width}x{height} is not a whole {CELL_W}x{CELL_H} cell raster")
            rgba = np.frombuffer(data, dtype=np.uint8).reshape(height, width, 4)
            rgb = np.ascontiguousarray(rgba[::-1, :, :3])  # bottom-up RGBA -> top-down RGB
            out, rms, ems = render_one(rgb, top, left)
            send(OUT_FRAME, frame_id, rms, ems, out)
        except Exception as exc:  # report and keep serving; the host decides whether to reset
            traceback.print_exc()
            send(OUT_ERROR, frame_id, payload=str(exc).encode()[:4000])


if __name__ == "__main__":
    main()
