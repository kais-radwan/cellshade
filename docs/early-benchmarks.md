# Early Cellshade experiments

These results document how the renderer evolved. The early tests used different colour tolerances,
capture settings and versions of the encoder. See [the benchmark guide](../BENCHMARKS.md)
for current methods and the [rendering guide](rendering.md) for current defaults.

## From the framebuffer to text

The original tests ran on an Intel i7-1185G7 with Iris Xe graphics, Mesa, headless Chromium 151,
Three.js r187 and Bun 1.3.4. The GPU ran ANGLE GL or Vulkan. The Aniterm worker used PyTorch
2.15 on the CPU, with four threads and 306 glyphs. These runs predate the Fast window and
the zero-tolerance default.

### Synthetic frames

The Aniterm worker's `--selftest` fed full-motion frames directly to the model and ANSI
diff encoder. The model dominated the CPU cost.

| Grid | Canvas | GlyphNet v3.2 (CPU) | C diff encoder |
|---|---|---:|---:|
| 80×22 | 480×264 | 43 ms | 0.4 ms |
| 120×34 | 720×408 | 108 ms | 0.8 ms |
| 160×45 | 960×540 | 204 ms | 1.4 ms |

### Courtyard without a terminal

`bench --sink` used a scripted camera. Timings are medians unless indicated. Capture to write
starts at the readback request and ends when the encoded bytes have been written to the sink.

| Backend | Grid | Emitted fps | Convert | Readback | Capture to write | KB/frame |
|---|---|---:|---:|---:|---:|---:|
| half-block (Vulkan) | 160×45 | **59.1** | 2.3 ms | 5.8 ms | 9.7 ms | 64 |
| half-block (GL) | 160×45 | 55.2 | 2.5 ms | 6.3 ms | 10.8 ms | 63 |
| half-block (GL) | 288×81 | 47.7 | 7.3 ms | 14.7 ms | 26.2 ms | 178 |
| glyph-fit | 80×22 | 9.2 | 97 ms | 6.4 ms | 111 ms | 26 |
| aniterm v3.2 | 80×22 | **16.3–16.6** | 54 ms | 6.2 ms | 66–68 ms | 24 |
| aniterm v3.2 | 120×34 | 7.2 | 131 ms | 9.3 ms | 272 ms¹ | 55 |

¹ This measurement preceded predictive capture credits. Frames spent about 112 ms waiting in
the host's pending slot. Issuing a credit before conversion finished cut about 40 ms of waiting
in a later Aniterm test.

### Interactive pseudo-terminal

[The test harness](../tools/pty_check.py) answered terminal probes, pressed and released W,
dragged the mouse, resized from 140 × 40 to 110 × 32 and quit. It checked that the application
restored the terminal and emitted no image escapes.

- At 140 × 39, half-blocks reached 56–57 emitted FPS. Resize recovery took 140 ms, including
  80 ms of debounce.
- At 80 × 23, the CPU Aniterm worker reached 14.5 FPS and a median capture-to-write time of 76 ms.
- The half-block input-to-write proxy was 48 ms at p50 and 67 ms at p95. The Python screen model
  slowed the pseudo-terminal. This measurement includes that backpressure.

### Fitting octants on the GPU

Moving glyph selection into the page reduced readback to two RGBA8 values per terminal cell.
The remaining host work was to compare the fitted grid with the previous screen and emit ANSI.

| Backend | Grid | Emitted fps | Convert (host) | Capture to write | Static scene |
|---|---|---:|---:|---:|---:|
| octant (Vulkan) | 174×37 | 57.6 | 0.2 ms | 7.1 ms | — |
| octant (Vulkan) | 288×81 | 53.2 | 1.0 ms | 10.8 ms | — |
| octant, calibration card, pty | 140×39 | 58.3 | 0.2 ms | 9 ms | ~450 B/frame |

## Dense grids

In a terminal with 3 × 7 pixel cells, the grid grew to 812 × 179. Sampling each octant once
reduced the courtyard's rendering cost considerably in a Vulkan run with `bench --sink`.

| Sampling | Emitted fps | GPU (readback wait) | Host encode | Capture to write | KB/frame |
|---|---:|---:|---:|---:|---:|
| before (fine grid, 4×8 px/cell) | 13.2 | 45.9 ms | 13.4 ms | 64.5 ms | 1105 |
| dots grid, 2×4 px/cell | 55.4 | 9.3 ms | 3.1 ms | 14.5 ms | 554 |

In Ghostty at the same grid size, around 30% of cells changed while the camera moved.
Colour escapes accounted for roughly 80% of the output. At about 16 MB/s, motion frames
of 0.6–1.5 MB could block the writer for 30–50 ms. Reusing colours across runs and choosing
equivalent inverted octants saved 15–20% of the bytes at the same error bound.

The next test used an autopilot camera and a pseudo-terminal limited to 16 MB/s. The
machine was also handling other work. **Both rows used nonzero colour tolerance.** Rate
control increased that tolerance during motion. It is now opt-in.

| Configuration | fps | KB/frame p50 | capture→terminal p50 / p95 | colour tolerance p50 / p95 |
|---|---:|---:|---:|---:|
| `--pace off` | 22 | 543 | 77 / 111 ms | 2 / 2 |
| rate control + 2 in flight | 39 | 196 | 43 / 68 ms | 13 / 23 |

With the terminal removed, pipelining alone increased the measured rate from 23.5 to 47 FPS
in that test. The [current pipeline](rendering.md#transfer-and-backpressure) limits work
in flight and keeps fixed-step captures in order.

## Terminal replay

A later test measured terminal output separately. Ghostty and Fast received matching SHA-256
streams at 940 × 260 cells of 2 × 4 pixels, centred on the same 1219 × 315 recordings. Each
run began with a full paint, then timed 60 exact-colour frames. Ghostty acknowledged parsing
with DA1. Fast drained GPU work with `glFinish`. The timings exclude scene rendering, readback
and ANSI encoding. The speedup applies to this output stage alone.

| Motion | Ghostty 1.3.1 | Fast window | Output speedup |
|---|---:|---:|---:|
| Walk | 36.42 ms/frame | 1.93 ms/frame | 18.9× |
| Turn | 39.03 ms/frame | 2.52 ms/frame | 15.5× |

```sh
bun tools/termbench.ts --term ghostty --font-size 1 --motion --grid 940x260 --out .logs/ghostty-motion.json
bun tools/termbench.ts --term fast --font-size 1 --motion --grid 940x260 --out .logs/fast-motion.json
```

The first replay records the two sequences if needed. Use a smaller common grid if either
window cannot fit the requested size. Compare the stream hashes in the two reports.
See [terminal replay](../BENCHMARKS.md#terminal-replay) for the wider comparison.
