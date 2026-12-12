#!/usr/bin/env python3
"""Score upstream Aniterm on the eval dataset, so neural glyph selection can be compared with the GPU fitter.

Runs, frame by frame in order (temporal state and the closed sync_shown loop behave as at runtime):
  aniterm    GlyphNet v3.2 (make_renderer, octants tier: 306 glyphs)
  glyph-fit  the exact Oklab least-squares fit over the SAME 306 glyphs, no network
Aniterm works on 6x12-pixel cells, so dataset frames (8x16 per cell) are area-resampled to 6x12 first; the
outputs are reconstructed at the dataset raster with Aniterm's coverage masks area-resampled to 8x16, then
scored with tools/eval/metrics.py against the original references. Bytes come from upstream's C diff encoder.

usage: .venv/bin/python -I tools/eval/aniterm_eval.py --name aniterm [--seqs a,b] [--backends aniterm,glyph-fit]
"""

import argparse
import importlib.util
import json
import os
import sys
import time

import numpy as np
import torch
from PIL import Image

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
spec = importlib.util.spec_from_file_location("ttmetrics", os.path.join(ROOT, "tools/eval/metrics.py"))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)

from aniterm.ansi import DiffWriter, tables_for_net  # noqa: E402
from aniterm.cells import Cells, to_uint8  # noqa: E402
from aniterm.glyphs import ALPHA_MASKS, CELL_H, CELL_W, GLYPH_TIERS  # noqa: E402
from aniterm.soft_render import glyph_masks, glyph_solve_oklab, to_blocks  # noqa: E402

N = len(GLYPH_TIERS["octants"])


def masks_at(ch, cw):
    """Aniterm 12x6 coverage masks area-resampled to ch x cw (dataset raster)."""
    m = ALPHA_MASKS[:N]
    k = np.lcm(CELL_H, ch) // CELL_H, np.lcm(CELL_W, cw) // CELL_W
    up = np.repeat(np.repeat(m, k[0], axis=1), k[1], axis=2)
    return up.reshape(N, ch, up.shape[1] // ch, cw, up.shape[2] // cw).mean(axis=(2, 4)).astype(np.float32)


def exact_fit(rgb, masks_t):
    with torch.no_grad():
        img = torch.from_numpy(rgb[None]).to(torch.float32)
        fg, bg, errors, _, _ = glyph_solve_oklab(to_blocks((img / 255.0).clamp(0.0, 1.0)), masks_t)
        glyph = errors[0].argmin(-1)
        index = glyph[..., None, None].expand(*glyph.shape, 1, 3)
        pick = lambda t: to_uint8((t[0] * 255.0).gather(2, index)[:, :, 0].numpy())  # noqa: E731
        return Cells(glyph.numpy(), pick(fg), pick(bg))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", default="aniterm")
    ap.add_argument("--dataset", default=os.path.join(ROOT, ".eval/frames"))
    ap.add_argument("--seqs")
    ap.add_argument("--backends", default="aniterm,glyph-fit")
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--exact", action="store_true", help="zero color tolerance and no perceptual skips")
    args = ap.parse_args()
    torch.set_num_threads(args.threads)
    names = args.seqs.split(",") if args.seqs else sorted(
        d for d in os.listdir(args.dataset) if os.path.exists(os.path.join(args.dataset, d, "meta.json")))
    out_root = os.path.join(ROOT, ".eval/results", args.name)
    os.makedirs(out_root, exist_ok=True)
    summary = {}
    for backend in args.backends.split(","):
        renderer = None
        if backend == "aniterm":
            from aniterm.play import make_renderer
            renderer = make_renderer("v3.2", glyph_tier="octants")
            tables = tables_for_net(renderer.net)
        else:
            masks_t = glyph_masks("cpu", alpha=True)[:N].contiguous()
            tables = None
        per_seq = {}
        for name in names:
            meta = json.load(open(os.path.join(args.dataset, name, "meta.json")))
            cols, rows, cw, ch, w, h = (meta[k] for k in ("cols", "rows", "cellW", "cellH", "width", "height"))
            masks = masks_at(ch, cw)
            writer = DiffWriter(-1, rows, cols, tolerance=0 if args.exact else 2, perceptual=not args.exact, custom_tables=tables)
            if renderer is not None:
                renderer.reset()
            refs, outs, nbytes, ms = [], [], [], []
            for i in range(meta["frames"]):
                ref = M.load_rgba(os.path.join(args.dataset, name, f"frame_{i:04d}.rgba"), w, h)[..., :3]
                small = np.asarray(Image.fromarray(np.ascontiguousarray(ref)).resize((cols * CELL_W, rows * CELL_H), Image.BOX))
                t0 = time.perf_counter()
                if renderer is not None:
                    if writer.prev is not None:
                        renderer.sync_shown(Cells(*writer.prev))
                    cells = renderer(np.ascontiguousarray(small))
                else:
                    cells = exact_fit(np.ascontiguousarray(small), masks_t)
                ms.append((time.perf_counter() - t0) * 1e3)
                nbytes.append(writer.encode(cells))
                g = np.asarray(cells.glyph, dtype=np.int64)
                m = masks[g]  # rows, cols, ch, cw
                fg, bg = cells.fg.astype(np.float32), cells.bg.astype(np.float32)
                img = m[..., None] * fg[:, :, None, None, :] + (1 - m[..., None]) * bg[:, :, None, None, :]
                outs.append(img.transpose(0, 2, 1, 3, 4).reshape(rows * ch, cols * cw, 3))
                refs.append(ref.astype(np.float32))
            res = M.score_sequence(refs, outs, rows, cols, ch, cw)
            res["kb_per_frame"] = float(np.mean(nbytes[1:])) / 1024
            res["cpu_ms_per_frame"] = float(np.median(ms))
            per_seq[name] = res
            k = len(refs) // 2
            y0, x0 = h // 3, w // 3
            crop = [np.clip(r[y0:y0 + h // 3, x0:x0 + w // 3], 0, 255).astype(np.uint8) for r in (refs[k], outs[k])]
            z = Image.fromarray(np.concatenate(crop, axis=1))
            z.resize((z.width * 2, z.height * 2), Image.NEAREST).save(os.path.join(out_root, f"{backend}-{name}-zoom.png"))
            print(f"{backend:10s} {name:14s} " + "  ".join(f"{k} {v:.4f}" for k, v in res.items()), flush=True)
        keys = list(next(iter(per_seq.values())).keys())
        overall = {k: float(np.mean([s[k] for s in per_seq.values()])) for k in keys}
        summary[backend] = {"sequences": per_seq, "overall": overall}
        print(f"{backend:10s} {'OVERALL':14s} " + "  ".join(f"{k} {v:.4f}" for k, v in overall.items()), flush=True)
    json.dump(summary, open(os.path.join(out_root, "summary.json"), "w"), indent=2)


if __name__ == "__main__":
    sys.exit(main())
