#!/usr/bin/env python3
"""Glyph vocabulary generator for the octant backend.

Rasterises the exact geometry Ghostty 1.3.1 uses for its built-in sprite glyphs (src/font/sprite/draw/*.zig) at high
resolution for a given terminal cell size, then emits:

  src/sdk/glyph-masks.ts         fractional coverage of every extra glyph at the fitter's SX x SY sample grid,
                                 per-glyph least-squares constants and complexity (consumed by the FIT shader)
  src/backends/glyph-table.ts    index -> character: 0..255 = the octant table (unchanged), 256+ = extra glyphs
  tools/glyphs/masks-8x16.npy    float32 [n_glyphs, 16, 8] coverage at the evaluation raster (metrics.py --masks)

  .venv/bin/python -I tools/glyphs/build.py [--cell 14x32] [--line-px 2] [--families eighths,wedges,...]

Geometry notes (all from the Ghostty source; see `families()` below for the per-codepoint mapping):
  * rectangles (`fill`/`block`) snap to whole device pixels (Fraction.min/max, @round); with a non-integer
    --cell the exact fractions are used instead;
  * smooth mosaics (U+1FB3C..1FB67) are anti-aliased polygons with vertices at x in {0, W/2, W}, y in {0, H/3,
    2H/3, H}; edge triangles use the pixel-rounded centre (round(W/2), round(H/2));
  * thin lines (U+2571..2573, U+1FBA0..1FBAE) are butt-capped strokes of `box_thickness` device pixels (the font's
    underline thickness rounded up: 2 px for JetBrains Mono in the user's 14x32 cell), so their coverage depends on
    the cell size: pass --line-px.
A glyph and its complement are the same partition for a two-colour fit (fg/bg swap), so only one of each pair is
kept, and glyphs whose coverage duplicates an octant pattern are dropped.

Default vocabulary (50 glyphs; chosen with an offline least-squares study over the eval dataset):
  eighths   U+2581/83/85/87 lower k/8, U+2589..258F left k/8 (8 horizontal + 7 vertical edge positions with octants)
  thirds    U+1FB02, U+1FB0E (sextant rows: full-width edges at 1/3 and 2/3 height)
  wedges    U+1FB3C..1FB51 smooth mosaics + U+25E2/25E3 full-cell diagonals (slanted edges)
  stripes   U+1FB70..1FB7B one-eighth stripes at inner positions (thin vertical / horizontal features)
  boxlines  U+2500, U+2502 light box lines (thin centred lines, box_thickness wide)
Available but off by default (little measured gain per shader cost): triangles, diagonals, cornerlines, corners8,
sextants, sixteenths.
"""

import argparse
import json
import os
import re
import sys

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
SUPER = 48  # fine raster: SUPER px per eval px (8x16 eval cell -> 384x768)
FW, FH = 8 * SUPER, 16 * SUPER


def zround(v):
    """Zig @round: half away from zero."""
    return float(np.floor(abs(v) + 0.5) * np.sign(v))


class Cell:
    def __init__(self, w, h, line_px):
        self.w, self.h, self.t = w, h, line_px
        self.integer = float(w).is_integer() and float(h).is_integer()
        # fine-raster sample centres in device-pixel coordinates (x right, y down, origin = cell top-left)
        xs = (np.arange(FW) + 0.5) * (w / FW)
        ys = (np.arange(FH) + 0.5) * (h / FH)
        self.X, self.Y = np.meshgrid(xs, ys)

    # -- Fraction.min / Fraction.max (common.zig): pixel-snapped edges of filled rectangles
    def fmin(self, f, size):
        return size - zround((1 - f) * size) if self.integer else f * size

    def fmax(self, f, size):
        return zround(f * size) if self.integer else f * size

    def rnd(self, v):
        return zround(v) if self.integer else v

    def empty(self):
        return np.zeros((FH, FW), bool)

    def rect(self, x0, y0, x1, y1):
        return (self.X >= x0) & (self.X < x1) & (self.Y >= y0) & (self.Y < y1)

    def fill(self, fx0, fx1, fy0, fy1):  # common.fill
        return self.rect(self.fmin(fx0, self.w), self.fmin(fy0, self.h), self.fmax(fx1, self.w), self.fmax(fy1, self.h))

    def block(self, align, fw, fh):  # block.block: w = round(W * fw), aligned left/right/upper/lower
        w = self.rnd(self.w * fw)
        h = self.rnd(self.h * fh)
        x = self.w - w if align == "right" else 0.0
        y = self.h - h if align == "lower" else 0.0
        return self.rect(x, y, x + w, y + h)

    def polygon(self, pts):
        """Non-zero fill of a simple polygon (all sprite polygons here are simple), anti-aliased by supersampling."""
        inside = np.zeros((FH, FW), np.int8)
        n = len(pts)
        for i in range(n):
            (x0, y0), (x1, y1) = pts[i], pts[(i + 1) % n]
            if y0 == y1:
                continue
            up = y0 < y1
            ylo, yhi = (y0, y1) if up else (y1, y0)
            cross = (self.Y >= ylo) & (self.Y < yhi)
            xi = x0 + (self.Y - y0) * (x1 - x0) / (y1 - y0)
            hit = cross & (self.X < xi)
            inside += np.where(hit, 1 if up else -1, 0).astype(np.int8)
        return inside != 0

    def line(self, p0, p1, thick):
        """canvas.line: butt-capped stroke = rectangle around the segment."""
        (x0, y0), (x1, y1) = p0, p1
        dx, dy = x1 - x0, y1 - y0
        ln = np.hypot(dx, dy)
        nx, ny = -dy / ln * thick / 2, dx / ln * thick / 2
        return self.polygon([(x0 + nx, y0 + ny), (x1 + nx, y1 + ny), (x1 - nx, y1 - ny), (x0 - nx, y0 - ny)])


# ------------------------------------------------------------------------------------------------ smooth mosaics
def smooth_mosaics(src):
    """Parse the SmoothMosaic.from(...) patterns straight from Ghostty's symbols_for_legacy_computing.zig."""
    text = open(src).read()
    out = {}
    for m in re.finditer(r"0x(1fb[0-9a-f]{2}) => SmoothMosaic\.from\(\s*((?:\\\\[^\n]*\n\s*){4})\)", text):
        rows = [r.strip()[2:] for r in m.group(2).strip().split("\n")]
        out[int(m.group(1), 16)] = "".join(r + "\n" for r in rows)[:15]
    return out


def mosaic_polygon(cell, pattern):
    p = pattern
    on = lambda i: p[i] == "#"  # noqa: E731
    tl = on(0)
    ul = on(4) and (not on(0) or not on(8))
    ll = on(8) and (not on(4) or not on(12))
    bl = on(12)
    bc = on(13) and (not on(12) or not on(14))
    br = on(14)
    lr = on(10) and (not on(14) or not on(6))
    ur = on(6) and (not on(10) or not on(2))
    tr = on(2)
    tc = on(1) and (not on(2) or not on(0))
    W, H = cell.w, cell.h
    upper, lower, center = H / 3, 2 * H / 3, W / 2
    pts = []
    for flag, pt in ((tl, (0, 0)), (ul, (0, upper)), (ll, (0, lower)), (bl, (0, H)), (bc, (center, H)), (br, (W, H)),
                     (lr, (W, lower)), (ur, (W, upper)), (tr, (W, 0)), (tc, (center, 0))):
        if flag:
            pts.append(pt)
    return cell.polygon(pts)


def edge_triangle(cell, edge):
    W, H = cell.w, cell.h
    mid, ctr = cell.rnd(H / 2), cell.rnd(W / 2)
    x0, y0, x1, y1 = {"top": (W, 0, 0, 0), "left": (0, 0, 0, H), "bottom": (0, H, W, H), "right": (W, H, W, 0)}[edge]
    return cell.polygon([(ctr, mid), (x0, y0), (x1, y1)])


def corner_triangle(cell, corner):
    W, H = cell.w, cell.h
    pts = {"tl": [(0, 0), (0, H), (W, 0)], "tr": [(0, 0), (W, H), (W, 0)],
           "bl": [(0, 0), (0, H), (W, H)], "br": [(0, H), (W, H), (W, 0)]}[corner]
    return cell.polygon(pts)


def corner_diagonal_lines(cell, corners):
    W, H, t = cell.w, cell.h, cell.t
    cx = (W // 2 + W % 2) if cell.integer else W / 2
    cy = (H // 2 + H % 2) if cell.integer else H / 2
    m = cell.empty()
    seg = {"tl": ((cx, 0), (0, cy)), "tr": ((cx, 0), (W, cy)), "bl": ((cx, H), (0, cy)), "br": ((cx, H), (W, cy))}
    for c in corners:
        m |= cell.line(*seg[c], t)
    return m


def box_diagonal(cell, kind):
    W, H, t = cell.w, cell.h, cell.t
    sx, sy = min(1.0, W / H), min(1.0, H / W)
    ur = cell.line((W + 0.5 * sx, -0.5 * sy), (-0.5 * sx, H + 0.5 * sy), t)
    ul = cell.line((-0.5 * sx, -0.5 * sy), (W + 0.5 * sx, H + 0.5 * sy), t)
    return {"/": ur, "\\": ul, "x": ur | ul}[kind]


def light_line(cell, vertical):
    W, H, t = cell.w, cell.h, cell.t
    if vertical:
        x = (W - t) // 2 if cell.integer else (W - t) / 2
        return cell.rect(x, 0, x + t, H)
    y = (H - t) // 2 if cell.integer else (H - t) / 2
    return cell.rect(0, y, W, y + t)


# ------------------------------------------------------------------------------------------------ families
def families(cell, ghostty):
    """{family: [(codepoint, fine mask)]} for every candidate sprite glyph."""
    eighth = [i / 8 for i in range(9)]
    f = {}
    # Block Elements: lower k/8 (U+2581..2587), left k/8 (U+2589..258F); complements (upper/right) are swaps.
    f["eighths"] = [(0x2580 + k, cell.block("lower", 1, k / 8)) for k in range(1, 8)] + \
                   [(0x2590 - k, cell.block("left", k / 8, 1)) for k in range(1, 8)]
    # One-eighth stripes at inner positions: vertical U+1FB70..1FB75, horizontal U+1FB76..1FB7B.
    f["stripes"] = [(0x1FB70 + n - 1, cell.fill(eighth[n], eighth[n + 1], 0, 1)) for n in range(1, 7)] + \
                   [(0x1FB76 + n - 1, cell.fill(0, 1, eighth[n], eighth[n + 1])) for n in range(1, 7)]
    # Smooth mosaics (wedges), full-cell diagonal halves, edge triangles and their combinations.
    pats = smooth_mosaics(os.path.join(ghostty, "src/font/sprite/draw/symbols_for_legacy_computing.zig"))
    if len(pats) != 44:
        sys.exit(f"expected 44 smooth mosaic patterns in the Ghostty source, found {len(pats)}")
    f["wedges"] = [(cp, mosaic_polygon(cell, pats[cp])) for cp in sorted(pats)] + \
                  [(0x25E2, corner_triangle(cell, "br")), (0x25E3, corner_triangle(cell, "bl")),
                   (0x25E4, corner_triangle(cell, "tl")), (0x25E5, corner_triangle(cell, "tr"))]
    tri = {e: edge_triangle(cell, e) for e in ("left", "top", "right", "bottom")}
    f["triangles"] = [(0x1FB6C, tri["left"]), (0x1FB6D, tri["top"]), (0x1FB6E, tri["right"]), (0x1FB6F, tri["bottom"]),
                      (0x1FB9A, tri["top"] | tri["bottom"])]
    # Thin lines (absolute thickness): box-drawing diagonals and the corner diagonal lines U+1FBA0..1FBAE.
    corners = [("tl",), ("tr",), ("bl",), ("br",), ("tl", "bl"), ("tr", "br"), ("bl", "br"), ("tl", "tr"), ("tl", "br"),
               ("tr", "bl"), ("tr", "bl", "br"), ("tl", "bl", "br"), ("tl", "tr", "br"), ("tl", "tr", "bl"),
               ("tl", "tr", "bl", "br")]
    f["diagonals"] = [(0x2571, box_diagonal(cell, "/")), (0x2572, box_diagonal(cell, "\\")), (0x2573, box_diagonal(cell, "x"))]
    f["cornerlines"] = [(0x1FBA0 + i, corner_diagonal_lines(cell, c)) for i, c in enumerate(corners)]
    f["boxlines"] = [(0x2500, light_line(cell, False)), (0x2502, light_line(cell, True))]
    # Sextants U+1FB00..1FB3B (2x3 grid; the codepoints skip the patterns that exist as block elements)
    sext = []
    for i in range(0x3C):
        bits = i + i // 0x14 + 1
        m = cell.empty()
        for k, (x0, x1, y0, y1) in enumerate([(0, .5, 0, 1 / 3), (.5, 1, 0, 1 / 3), (0, .5, 1 / 3, 2 / 3), (.5, 1, 1 / 3, 2 / 3),
                                              (0, .5, 2 / 3, 1), (.5, 1, 2 / 3, 1)]):
            if bits >> k & 1:
                m |= cell.fill(x0, x1, y0, y1)
        sext.append((0x1FB00 + i, m))
    f["sextants"] = sext
    f["thirds"] = [g for g in sext if g[0] in (0x1FB02, 0x1FB0E)]  # full-width splits at 1/3 and 2/3 height
    # Sixteenth blocks and quarter strips U+1CE90..1CEAF (4x4 grid)
    q = [i / 4 for i in range(5)]
    six = [(0x1CE90 + r * 4 + c, cell.fill(q[c], q[c + 1], q[r], q[r + 1])) for r in range(4) for c in range(4)]
    strips = [(0, 2, 3, 4), (1, 4, 3, 4), (0, 3, 3, 4), (0, 2, 3, 4), (0, 1, 2, 4), (0, 1, 1, 4), (0, 1, 0, 3), (0, 1, 0, 2),
              (0, 2, 0, 1), (0, 3, 0, 1), (1, 4, 0, 1), (2, 4, 0, 1), (3, 4, 0, 2), (3, 4, 0, 3), (3, 4, 1, 4), (3, 4, 2, 4)]
    strips[0] = (2, 4, 3, 4)
    six += [(0x1CEA0 + i, cell.fill(q[a], q[b], q[c], q[d])) for i, (a, b, c, d) in enumerate(strips)]
    f["sixteenths"] = six
    # L-shaped one-eighth corners U+1FB7C..1FB7F
    l8 = {a: cell.block(a, 1 / 8, 1) for a in ("left", "right")}
    h8 = {a: cell.block(a, 1, 1 / 8) for a in ("upper", "lower")}
    f["corners8"] = [(0x1FB7C, l8["left"] | h8["lower"]), (0x1FB7D, l8["left"] | h8["upper"]),
                     (0x1FB7E, l8["right"] | h8["upper"]), (0x1FB7F, l8["right"] | h8["lower"])]
    return f


def downsample(fine, gh, gw):
    return fine.reshape(gh, FH // gh, gw, FW // gw).mean(axis=(1, 3)).astype(np.float32)


def complexity(fine):
    """Boundary length inside the cell in octant sub-cell units: |d/dx| summed per sub-cell height + |d/dy| per
    sub-cell width. For an octant pattern this is exactly its internal-edge count (the fitter's `edges(p)`)."""
    m = fine.astype(np.float32)
    tvx = np.abs(np.diff(m, axis=1)).sum() / (FH / 4)
    tvy = np.abs(np.diff(m, axis=0)).sum() / (FW / 2)
    return float(tvx + tvy)


def octant_fine(p):
    ys, xs = np.mgrid[0:FH, 0:FW]
    bit = (ys * 4 // FH) * 2 + (xs * 2 // FW)
    return ((p >> bit) & 1).astype(bool)


def select(cell, ghostty, names, sx, sy):
    fams = families(cell, ghostty)
    octs = np.stack([downsample(octant_fine(p), sy, sx) for p in range(256)])
    chosen, seen = [], []
    for name in names:
        for cp, fine in fams[name]:
            cov = fine.mean()
            if cov < 1e-4 or cov > 1 - 1e-4:
                continue
            s = downsample(fine, sy, sx)
            e = downsample(fine, 16, 8)
            dup = False
            for ref in [*seen, *octs]:  # same partition as a kept glyph or an octant (or their complement)
                if np.abs(ref - s).max() < 0.02 or np.abs(ref - (1 - s)).max() < 0.02:
                    dup = True
                    break
            if dup:
                continue
            seen.append(s)
            chosen.append({"cp": cp, "family": name, "sample": s, "eval": e, "complexity": complexity(fine)})
    return chosen


def write_outputs(chosen, sx, sy, cell, args):
    from_table = open(os.path.join(ROOT, "src/backends/octant-table.ts")).read()
    if "OCTANT_CHARS" not in from_table:
        sys.exit("octant-table.ts not found")
    n = len(chosen)
    head = (f"// Generated by tools/glyphs/build.py (--cell {args.cell} --line-px {args.line_px} --families {args.families}).\n"
            f"// Do not edit by hand. Geometry: Ghostty 1.3.1 sprite glyphs (src/font/sprite/draw/*.zig).\n")
    # 1. shader data: coverage at the sample grid, row 0 = top, plus per-glyph constants.
    flat = np.concatenate([g["sample"].reshape(-1) for g in chosen]) if n else np.zeros(0)
    consts = []
    for g in chosen:
        m = g["sample"].reshape(-1).astype(np.float64)
        consts += [float((m * m).sum()), float((m * (1 - m)).sum()), float(((1 - m) ** 2).sum()), g["complexity"]]
    fmt = lambda a: ", ".join(f"{v:.6g}" for v in a)  # noqa: E731
    ts = head + (
        "// Extra glyphs for the FIT pass, indices 256.. (see src/backends/glyph-table.ts for the characters).\n"
        f"export const EXTRA_SAMPLES_X = {sx};\nexport const EXTRA_SAMPLES_Y = {sy};\n"
        f"export const EXTRA_COUNT = {n};\n"
        "/** Fractional coverage, glyph-major, then sample row (0 = top), then sample column. */\n"
        f"export const EXTRA_MASKS = new Float32Array([{fmt(flat)}]);\n"
        "/** Per glyph: a = sum m^2, b = sum m(1-m), c = sum (1-m)^2 over the samples, complexity (sub-cell edge units). */\n"
        f"export const EXTRA_CONSTS = new Float32Array([{fmt(consts)}]);\n"
        f"/** Glyph family per extra glyph (for diagnostics). */\n"
        f"export const EXTRA_FAMILIES: readonly string[] = {json.dumps([g['family'] for g in chosen])};\n")
    open(os.path.join(ROOT, "src/sdk/glyph-masks.ts"), "w").write(ts)
    # 2. host table
    chars = [chr(g["cp"]) for g in chosen]
    tt = head + (
        "// Index -> character for the octant backend: 0..255 are the octant patterns (octant-table.ts, unchanged),\n"
        "// 256.. the extra sprite glyphs in the order of src/sdk/glyph-masks.ts.\n"
        'import { OCTANT_CHARS } from "./octant-table";\n\n'
        f"export const EXTRA_CHARS: readonly string[] = {json.dumps(chars, ensure_ascii=True)};\n"
        "export const GLYPH_TABLE: readonly string[] = [...OCTANT_CHARS, ...EXTRA_CHARS];\n")
    open(os.path.join(ROOT, "src/backends/glyph-table.ts"), "w").write(tt)
    # 3. eval masks
    ys, xs = np.mgrid[0:16, 0:8]
    bit = (ys * 4 // 16) * 2 + (xs * 2 // 8)
    octs = np.stack([((p >> bit) & 1).astype(np.float32) for p in range(256)])
    ev = np.concatenate([octs, np.stack([g["eval"] for g in chosen])]) if n else octs
    np.save(os.path.join(ROOT, "tools/glyphs/masks-8x16.npy"), ev.astype(np.float32))
    print(f"{n} extra glyphs ({', '.join(f'{k} {sum(g['family'] == k for g in chosen)}' for k in dict.fromkeys(g['family'] for g in chosen))})"
          f" at {sx}x{sy} samples; eval masks {ev.shape}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cell", default="14x32", help="terminal cell size in device pixels, WxH (Ghostty CSI 16 t)")
    ap.add_argument("--line-px", type=float, default=2.0,
                    help="Ghostty box_thickness in device pixels: max(1, ceil(underline thickness)); "
                    "JetBrains Mono: 50/1000 em at the 24 px em of a 14x32 cell -> 2")
    ap.add_argument("--families", default="eighths,thirds,wedges,stripes,boxlines")
    ap.add_argument("--samples", default=None, help="fitter sample grid SXxSY (default: src/sdk/octant.ts)")
    ap.add_argument("--ghostty", default=os.path.join(ROOT, ".cache/ghostty"), help="Ghostty v1.3.1 source checkout")
    args = ap.parse_args()
    w, h = (float(v) for v in args.cell.split("x"))
    if args.samples:
        sx, sy = (int(v) for v in args.samples.split("x"))
    else:
        src = open(os.path.join(ROOT, "src/sdk/octant.ts")).read()
        sx = int(re.search(r"SAMPLES_X = (\d+)", src).group(1))
        sy = int(re.search(r"SAMPLES_Y = (\d+)", src).group(1))
    cell = Cell(w, h, args.line_px)
    chosen = select(cell, args.ghostty, args.families.split(","), sx, sy)
    write_outputs(chosen, sx, sy, cell, args)


if __name__ == "__main__":
    main()
