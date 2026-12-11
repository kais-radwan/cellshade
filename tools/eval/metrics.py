#!/usr/bin/env python3
"""Score glyph-fit results against reference frames (numpy only, no torch).

Reconstruction: every cell is drawn the way a terminal draws it — glyph coverage mask m (cellH x cellW, values in
[0, 1]) blended between bg and fg in sRGB space: px = m * fg + (1 - m) * bg. Default masks are the exact 2x4
octant patterns (index = bit pattern, bit i = row * 2 + col, row 0 on top). Pass --masks FILE.npy with a
float32 array [n_glyphs, cellH, cellW] when the fitter emits other glyph indices; index i uses masks[i].

Metrics (per frame, averaged per sequence; "overall" = mean over sequences):
  ssim          luma SSIM (Gaussian 11x11, sigma 1.5)                          higher is better
  gmsd          gradient magnitude similarity deviation (edge fidelity)        lower is better
  edge_f1       Sobel edge-map F1 with 1 px tolerance                          higher is better
  delta_e       mean Oklab Euclidean colour error                              lower is better
  delta_e_blur  Oklab error after a Gaussian blur (sigma 4 px) in linear light: colour as seen from a viewing
                distance, where ordered dithering between palette colours averages out   lower is better
  flicker       share of still cells (reference barely changes) that visibly change in the output  lower
  temporal_err  mean |d(output)/dt - d(reference)/dt| in luma, per pixel       lower is better
  kb_per_frame  terminal bytes per frame from the real diff encoder            lower is better
The same metrics for a half-block rendering of the references are reported as `halfblock` for context.
"""

import argparse
import json
import os
import sys

import numpy as np
from PIL import Image


def load_rgba(path, w, h):
    return np.fromfile(path, np.uint8).reshape(h, w, 4)[::-1]  # bottom-up -> top-down


def octant_masks(cell_h, cell_w):
    ys, xs = np.mgrid[0:cell_h, 0:cell_w]
    bit = (ys * 4 // cell_h) * 2 + (xs * 2 // cell_w)
    return np.stack([((p >> bit) & 1).astype(np.float32) for p in range(256)])


def reconstruct(cells, masks, cols, rows, cell_w, cell_h):
    fg = cells[:, 0::2, :3].astype(np.float32)
    bg = cells[:, 1::2, :3].astype(np.float32)
    idx = cells[:, 0::2, 3].astype(np.int64) | (cells[:, 1::2, 3].astype(np.int64) << 8)
    if idx.max() >= len(masks):
        raise ValueError(f"glyph index {idx.max()} has no mask (pass --masks)")
    m = masks[idx]  # rows, cols, ch, cw
    img = m[..., None] * fg[:, :, None, None, :] + (1 - m[..., None]) * bg[:, :, None, None, :]
    return img.transpose(0, 2, 1, 3, 4).reshape(rows * cell_h, cols * cell_w, 3), idx


def to_linear(c):
    c = c / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def to_srgb8(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055) * 255.0


def halfblock(ref, cols, rows, cell_w, cell_h):
    lin = to_linear(ref.astype(np.float32)).reshape(rows, 2, cell_h // 2, cols, cell_w, 3).mean(axis=(2, 4))
    halves = to_srgb8(lin)  # rows, 2, cols, 3
    return np.repeat(np.repeat(halves.transpose(0, 1, 2, 3), cell_h // 2, axis=1), cell_w, axis=2).reshape(rows * cell_h, cols * cell_w, 3)


def oklab(img):
    c = to_linear(img)
    l = 0.4122214708 * c[..., 0] + 0.5363325363 * c[..., 1] + 0.0514459929 * c[..., 2]
    m = 0.2119034982 * c[..., 0] + 0.6806995451 * c[..., 1] + 0.1073969566 * c[..., 2]
    s = 0.0883024619 * c[..., 0] + 0.2817188376 * c[..., 1] + 0.6299787005 * c[..., 2]
    l, m, s = np.cbrt(l), np.cbrt(m), np.cbrt(s)
    return np.stack([0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                     1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                     0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s], -1)


def luma(img):
    return img[..., 0] * 0.299 + img[..., 1] * 0.587 + img[..., 2] * 0.114


def blur(x, sigma=1.5, radius=5):
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
    k /= k.sum()
    p = np.pad(x, radius, mode="reflect")
    tmp = sum(k[i] * p[:, i:i + x.shape[1]] for i in range(2 * radius + 1))
    return sum(k[i] * tmp[i:i + x.shape[0], radius:radius + x.shape[1]] for i in range(2 * radius + 1))


def ssim(a, b):
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ma, mb = blur(a), blur(b)
    va, vb, cov = blur(a * a) - ma * ma, blur(b * b) - mb * mb, blur(a * b) - ma * mb
    return float((((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))).mean())


def grad(x, kind="sobel"):
    p = np.pad(x, 1, mode="edge")
    w = 2.0 if kind == "sobel" else 1.0
    gx = (p[:-2, 2:] + w * p[1:-1, 2:] + p[2:, 2:]) - (p[:-2, :-2] + w * p[1:-1, :-2] + p[2:, :-2])
    gy = (p[2:, :-2] + w * p[2:, 1:-1] + p[2:, 2:]) - (p[:-2, :-2] + w * p[:-2, 1:-1] + p[:-2, 2:])
    return np.hypot(gx, gy) / (2 + w)


def gmsd(a, b):
    ga, gb = grad(a, "prewitt"), grad(b, "prewitt")
    c = 170.0
    return float(((2 * ga * gb + c) / (ga * ga + gb * gb + c)).std())


def dilate(e):
    p = np.pad(e, 1)
    return np.max([p[i:i + e.shape[0], j:j + e.shape[1]] for i in range(3) for j in range(3)], axis=0)


def edge_f1(a, b, thresh=24.0):
    ea, eb = grad(a) > thresh, grad(b) > thresh
    if not ea.any() and not eb.any():
        return 1.0
    prec = (eb & dilate(ea)).sum() / max(1, eb.sum())
    rec = (ea & dilate(eb)).sum() / max(1, ea.sum())
    return float(0 if prec + rec == 0 else 2 * prec * rec / (prec + rec))


def cell_means(y, rows, cols, cell_h, cell_w):
    return y.reshape(rows, cell_h, cols, cell_w).mean(axis=(1, 3))


def blur_rgb(img, sigma=4.0):
    lin = to_linear(img)
    out = np.stack([blur(lin[..., k], sigma=sigma, radius=int(3 * sigma)) for k in range(3)], -1)
    return to_srgb8(out)


def score_sequence(refs, outs, rows, cols, cell_h, cell_w):
    per = {k: [] for k in ("ssim", "gmsd", "edge_f1", "delta_e", "delta_e_blur")}
    flick, terr = [], []
    prev = None
    for ref, out in zip(refs, outs):
        ly, lo = luma(ref), luma(out)
        per["ssim"].append(ssim(ly, lo))
        per["gmsd"].append(gmsd(ly, lo))
        per["edge_f1"].append(edge_f1(ly, lo))
        per["delta_e"].append(float(np.linalg.norm(oklab(ref) - oklab(out), axis=-1).mean()))
        per["delta_e_blur"].append(float(np.linalg.norm(oklab(blur_rgb(ref)) - oklab(blur_rgb(out)), axis=-1).mean()))
        if prev is not None:
            pr, po = prev
            dref = np.abs(ly - pr).reshape(rows, cell_h, cols, cell_w).mean(axis=(1, 3))
            dout = np.abs(lo - po).reshape(rows, cell_h, cols, cell_w).mean(axis=(1, 3))
            still = dref < 1.0
            if still.any():
                flick.append(float((dout[still] > 2.0).mean()))
            terr.append(float(np.abs((lo - po) - (ly - pr)).mean()))
        prev = (ly, lo)
    res = {k: float(np.mean(v)) for k, v in per.items()}
    res["flicker"] = float(np.mean(flick)) if flick else 0.0
    res["temporal_err"] = float(np.mean(terr)) if terr else 0.0
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dataset", required=True)
    ap.add_argument("--results", required=True)
    ap.add_argument("--seqs", required=True)
    ap.add_argument("--masks")
    ap.add_argument("--sheets", action="store_true", help="write <seq>.png: reference / output / half-block")
    ap.add_argument("--no-halfblock", action="store_true")
    args = ap.parse_args()
    enc = json.load(open(os.path.join(args.results, "encode.json")))
    summary = {"sequences": {}, "fit_ms": enc.get("fitTimes", {})}
    for name in args.seqs.split(","):
        meta = json.load(open(os.path.join(args.dataset, name, "meta.json")))
        cols, rows, cw, ch, w, h = (meta[k] for k in ("cols", "rows", "cellW", "cellH", "width", "height"))
        masks = np.load(args.masks).astype(np.float32) if args.masks else octant_masks(ch, cw)
        if masks.shape[1:] != (ch, cw):
            sys.exit(f"masks are {masks.shape[1:]}, dataset cells are {(ch, cw)}")
        refs, outs, hbs = [], [], []
        for i in range(meta["frames"]):
            ref = load_rgba(os.path.join(args.dataset, name, f"frame_{i:04d}.rgba"), w, h)[..., :3].astype(np.float32)
            cells = load_rgba(os.path.join(args.results, name, f"cells_{i:04d}.rgba"), cols * 2, rows)
            out, _ = reconstruct(cells, masks, cols, rows, cw, ch)
            refs.append(ref)
            outs.append(out)
            if not args.no_halfblock:
                hbs.append(halfblock(ref, cols, rows, cw, ch))
        res = score_sequence(refs, outs, rows, cols, ch, cw)
        b = enc["bytes"][name]
        res["kb_per_frame"] = float(np.mean(b[1:] if len(b) > 1 else b)) / 1024
        entry = {"output": res}
        if hbs:
            entry["halfblock"] = score_sequence(refs, hbs, rows, cols, ch, cw)
        summary["sequences"][name] = entry
        if args.sheets:
            k = len(refs) // 2
            rows_img = [refs[k], outs[k]] + ([hbs[k]] if hbs else [])
            sheet = np.concatenate([np.clip(r, 0, 255).astype(np.uint8) for r in rows_img], axis=0)
            Image.fromarray(sheet).save(os.path.join(args.results, f"{name}.png"))
            # 2x zoom of the centre third for detail inspection: reference | output
            y0, x0 = h // 3, w // 3
            crop = [np.clip(r[y0:y0 + h // 3, x0:x0 + w // 3], 0, 255).astype(np.uint8) for r in (refs[k], outs[k])]
            z = Image.fromarray(np.concatenate(crop, axis=1))
            z.resize((z.width * 2, z.height * 2), Image.NEAREST).save(os.path.join(args.results, f"{name}-zoom.png"))
    keys = ["ssim", "gmsd", "edge_f1", "delta_e", "delta_e_blur", "flicker", "temporal_err", "kb_per_frame"]
    summary["overall"] = {k: float(np.mean([s["output"][k] for s in summary["sequences"].values()])) for k in keys}
    if not args.no_halfblock:
        hk = keys[:-1]
        summary["overall_halfblock"] = {k: float(np.mean([s["halfblock"][k] for s in summary["sequences"].values()])) for k in hk}
    json.dump(summary, open(os.path.join(args.results, "summary.json"), "w"), indent=2)
    fmt = lambda d: "  ".join(f"{k} {v:.4f}" for k, v in d.items())  # noqa: E731
    for name, s in summary["sequences"].items():
        print(f"{name:16s} {fmt(s['output'])}")
    print(f"{'OVERALL':16s} {fmt(summary['overall'])}")
    if "overall_halfblock" in summary:
        print(f"{'(half-block)':16s} {fmt(summary['overall_halfblock'])}")
    print(f"fit_ms {json.dumps(summary['fit_ms'])}")


if __name__ == "__main__":
    main()
