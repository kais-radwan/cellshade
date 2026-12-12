# three-terminal (feasibility test)

A first, working cut of the [scope of work](../../Downloads/three-terminal-scope-of-work.md) — M0, M1 and
most of M2 — built to find out whether the idea holds up on real hardware. A live Three.js scene runs on the
GPU in a hidden Chromium, its final framebuffer is read back asynchronously, streamed as binary frames to a
Bun host, converted to glyphs, and written to the terminal as UTF-8 + 24-bit ANSI only.

```
Three.js app (own loop) ─► SDK capture: PBO readPixels + fence ─► loopback WebSocket (binary, token, credits)
  ─► Bun host: newest-frame slot ─► backend ─► ordered single writer ─► terminal (?2026 synchronized)
                                    ├ octant      (GPU glyph fit in the page, default; host only diff-encodes)
                                    ├ half-block  (native CPU encoder with TypeScript fallback)
                                    ├ glyph-fit   (Aniterm exact Oklab solver, Python worker)
                                    └ aniterm     (Aniterm GlyphNet v3.2, Python worker)
terminal keys/mouse (kitty protocol, SGR-pixel mouse, focus) ─► host ─► JSON input events ─► app
```

## Run it

```bash
bun install                            # octant and half-block need Bun and chromium on PATH
bun src/cli.ts doctor                  # GPU / Chromium / font tier / terminal report
bun src/cli.ts demo --angle vulkan     # walkable courtyard, GPU octant glyphs, full terminal size (b: half-block)
bun src/cli.ts demo --angle vulkan --term fast --font-size 1   # dedicated text window, 2x4 px cells
scripts/setup.sh                       # optional Python workers for glyph-fit and aniterm
bun src/cli.ts demo --backend octant,half-block,glyph-fit,aniterm   # press b to cycle backends live
bun src/cli.ts demo --scene calibration
bun src/cli.ts bench --backend aniterm --grid 80x22 --sink   # JSON timing report, no terminal needed
bun src/cli.ts serve                   # the same app in a normal browser tab
```

Use WASD to move, Shift to run, drag or arrows to look, b to cycle backends, p to pause, i to toggle the HUD,
r to repaint and q/Esc to quit. If Vulkan is unavailable, omit `--angle vulkan` to use Chromium's default.

### Trying other scenes

The glTF viewer loads `.glb` files from `.eval/assets/`. This directory is local and excluded from Git.
With these models present, you can try each one directly.

```bash
bun src/cli.ts demo --angle vulkan --term fast --scene gltf --autopilot  # LittlestTokyo.glb
bun src/cli.ts demo --angle vulkan --term fast --scene gltf --param model=RobotExpressive.glb
bun src/cli.ts demo --angle vulkan --term fast --scene gltf --param model=ferrari.glb
bun src/cli.ts demo --angle vulkan --term fast --scene gltf --param model=collision-world.glb
```

For manual control, omit `--autopilot`. Drag or use A/D to orbit and W/S to zoom. The camera fits its
depth range to the model as you zoom. This reduces flicker where nearby surfaces overlap in large scenes
such as Littlest Tokyo. The calibration card runs without model files using `--scene calibration`.

### River game

`--scene river` loads the single-file game build at `../3d-scene/index.html`. Use `--html PATH` for
another build of this game. The adapter serves a copy in memory and uses the game's Three.js,
camera and post-processing. The boat moves automatically. Allow time for terrain and shaders to load.

```bash
bun src/cli.ts demo --scene river --angle vulkan --term fast --font-size 1  # highest detail
bun src/cli.ts demo --scene river --angle vulkan --term fast --font-size 2
```

On a 1920×1080 display, size 1 fits 960×266 cells above the status line. Each of the
1920×1064 game pixels contributes one octant sample. Size 2 fits 480×133 cells and runs
the game at 960×532. Both use the same two-color fit and preserve its visible colors at
the default tolerance. See the [live measurements](BENCHMARKS.md#live-river-octants).

To see how much detail each glyph can carry at a fixed **terminal grid**, use the first demo below.
To compare the two **half-block encoders** at a fixed resolution, use the second. Both run the game
in the same browser pipeline and send only UTF-8 and ANSI to the same terminal.

```bash
scripts/setup-bench.sh blocks   # one-time build of Rasterminal's Unicode encoder
bun src/cli.ts demo --scene river --angle vulkan --term fast --font-size 2 --backend rasterminal,octant
bun src/cli.ts demo --scene river --angle vulkan --term fast --font-size 2 --backend rasterminal,half-block --ss 1
```

Press **b** to switch. The status bar is amber for Rasterminal, violet for our octants and teal
for our half-blocks. It shows the active backend, emitted FPS, grid, game resolution and write time.
Press **q** to see separate timings for each run. At 480×133 cells, half-blocks use a 480×266
game frame. Octants sample 960×532 and fit two colors to each 2×4 pattern. The two half-block
encoders should look identical for matching inputs. For a repeatable measurement using the exact
same game frames, see [River encoder comparison](BENCHMARKS.md#river-encoder-comparison).

### Exact colour and the fast terminal

The default is **`--pace off --tolerance 0`**. In truecolor mode, the encoder preserves the visible RGB values
and glyphs selected by the fitter, including during motion. The original Three.js picture still goes through
the two-colour glyph fit. A complementary octant with its two colours exchanged gives the same eight dots.

- With no window flags the app writes to your current terminal. Ghostty and Kitty support the full octant
  tier. For a separate Ghostty window use `--term ghostty --font-size 1 --colors truecolor`.
- **`--term fast`** opens a dedicated local window. At zero tolerance the native truecolor octant encoder
  pads each RGB component to three decimal digits for faster formatting and parsing. That costs some extra
  bytes in memory. Ordinary terminals keep the compact ANSI stream. A C parser updates a grid of UTF-8
  glyphs and colours, then OpenGL draws the grid in one call. At sizes 1 and 2 the shader reads the octant
  mask directly from the glyph index. Other characters use the font atlas. The parser implements the
  sequences this app emits and cannot run an arbitrary shell. It supports the worker glyph sets up through `octants`.
  Use `--windowed` to start smaller, F11 for fullscreen and +/− to zoom. Cell width is twice the font-size
  setting, rounded to whole pixels. The status line stays at least 16 pixels tall.
- Tested on Linux with Intel Iris Xe graphics. The fast window needs a graphical session, a C compiler,
  `pkg-config`, SDL2, OpenGL 3.3, FreeType development files, `fc-match` and a monospace font.
  Check the build dependencies with `pkg-config --cflags --libs sdl2 gl freetype2`. The regular terminal
  path also works without these libraries. It falls back to the TypeScript encoder if C compilation fails.
  The native encoder detects AVX2 at runtime and has a scalar fallback.

The demo keeps processing input and simulation ticks while it waits for the writer. It submits GPU work
when the host has room for a frame. At a single pixel per sample, one Oklab lightness value also gives both
ends of the sample's lightness range, saving a render target. The host compares fitted cells in batches,
skips unchanged ones and writes exact-colour runs in one pass. On a regular terminal it groups each
synchronized update into an ordered vectored write.

For large octant frames, the browser compares adjacent pairs of cells with the previous GPU readback.
It sends a bit mask and the changed pairs to Bun over the local WebSocket. Bun reconstructs every frame
before deciding which to present. A resize or backend change starts with a full frame. Small frames,
incompressible data and browsers without WebAssembly SIMD use the full message format. The terminal
still gets only UTF-8 and ANSI. The included WebAssembly module is built from `src/sdk/pack.c`.
Set `TT_DELTA=0` to compare full messages, and check `transport.bytesPerFrame` in the benchmark report.

During live River runs in the fast window a browser worker sends completed frames while two
GPU readback buffers alternate. For truecolor octants the host allows one extra frame for the transfer. If a delta
would be as large as a full frame, the next eight readbacks go straight into reusable transfer
buffers. Compression resumes from a fresh full frame. The worker never talks to the terminal.
Check `transport.frameWorker` in the report or use `--param frameWorker=0` to compare the direct
connection. Fixed-step recordings keep one frame in flight.

### Comparing renderers and terminals

See [BENCHMARKS.md](BENCHMARKS.md) for the measured results, protocol checks, dependencies,
VM replay and the distinction between frames encoded, accepted by a terminal and displayed.
The tests use Unicode text and ANSI colour throughout. The turntable uses truecolour half-blocks
so the renderers have the same output resolution. The terminal test replays matching octant bytes.

```bash
scripts/setup-bench.sh                       # optional, builds Rasterminal and ratatui-3d locally
bun run bench:3d --ratatui                   # generated knot, no downloaded model needed
bun run bench:3d --grid 940x260 --repeat 10  # needs .eval/assets/LittlestTokyo.glb
bun run bench:3d --grid 320x80 --octant     # adds our 2×4 mode as a separate reference
bun run bench:terminals --terms ghostty,kitty,foot,fast --grid 160x40
bun tools/termbench.ts --term current --motion --grid 80x24 --repeat 5
```

Use `--term` with `ghostty`, `alacritty`, `kitty`, `foot`, `wezterm`, `xfce4-terminal`, `xterm` or
`fast` for a fresh demo window. In `bench`, `--frames 180` waits for assets and advances the
camera by 1/60 s per emitted frame. Use `--seconds 10` for the usual real-time simulation.

### Replaying motion

These are **terminal output timings** on the Intel laptop. Both terminals received matching SHA-256 streams
at 940×260 cells of 2×4 pixels, centre-cropped from 1219×315 recordings. Each run starts with a full paint,
then measures 60 exact-colour frames. Ghostty acknowledged parsing the batch with DA1. The fast window
drained its GPU work with `glFinish`. The timings exclude Three.js, readback and encoding. Live FPS also
depends on those stages, the frame cap and the display refresh rate.

| Motion | Ghostty 1.3.1 | Fast window | Output speedup |
|---|---:|---:|---:|
| Walk | 36.42 ms/frame | 1.93 ms/frame | 18.9× |
| Turn | 39.03 ms/frame | 2.52 ms/frame | 15.5× |

Run these commands from the repo root. The first replay records the two sequences if missing. Pick a smaller
common `--grid` if the windows cannot both fit 940×260. Compare the SHA-256 values in the two JSON reports.

```bash
bun tools/termbench.ts --term ghostty --font-size 1 --motion --grid 940x260 --out .logs/ghostty-motion.json
bun tools/termbench.ts --term fast    --font-size 1 --motion --grid 940x260 --out .logs/fast-motion.json
bun test
bun tools/encoder_check.ts --compare .eval/dumps/auto-1219x315 --tol 0 --fast
bun tools/encoder_check.ts --compare .eval/dumps/yaw-1219x315 --tol 0 --fast
bun src/cli.ts bench --angle vulkan --term fast --seconds 10   # end-to-end emitted FPS and latency
```

### Any terminal (compat tiers)

At startup the terminal is probed once (XTVERSION, DA2, DECRQSS 24-bit round trip, XTGETTCAP, OSC 4/10/11,
DECRQM ?2026 — all bounded by a final DA1, 500 ms timeout; legacy TERMs only get DA1), tmux is asked about its
client terminal, and env/terminfo/a known-terminal table fill the gaps (`src/caps.ts`). Two tiers result, shown
in the HUD and by `doctor` (which also prints glyph and colour swatches and a test picture per tier):

- colours `truecolor | 256 | 16 | 8 | mono` — palettes mapped in Oklab (theme colours read with OSC 4), Linux
  console uses bold-bright fg + 8 bg colours with ordered dithering (`--dither on` elsewhere), mono dithers to
  1 bit (or an ASCII ramp);
- glyphs `octant` (everything: Unicode 16 octants + all extra sprite glyphs incl. ◢◣) `| legacy13` (Unicode 13
  wedges/stripes/thirds) `| quadrant` (U+2580–259F incl. eighths, plus ─│) `| halfblock` (▀▄▌▐█─│, CP437/WGL4)
  `| ascii` (7-bit) — the GPU fit is gated to the tier's glyphs (`glyphMask` uniform over all 306 indices), the host
  maps them to characters.

Override with `--colors …` or `--glyphs …`. On a regular terminal, `NO_COLOR` selects mono and a non-UTF-8 locale
selects ASCII. For a slow terminal, opt into the former adaptive settings with `--pace auto --tolerance 2`.
These can raise colour tolerance, cap FPS, switch to 256 colours and shrink the grid under load.

## Earlier feasibility measurements (this laptop)

These historical runs predate the exact-colour defaults and the fast window.

Reference setup: i7-1185G7, Intel Iris Xe (Mesa, ANGLE GL/Vulkan in headless Chromium 151 — real GPU,
not SwiftShader), **no NVIDIA GPU**, so Aniterm runs on its PyTorch CPU path (torch 2.15 CPU, 4 threads,
octants tier, 306 glyphs). three r187, Bun 1.3.4. Scene: `world`, scripted camera for benches.

**M0 — Aniterm frame-in/ANSI-out with no video path** (synthetic full-motion frames, `worker.py --selftest`):

| Grid | Canvas | GlyphNet v3.2 (CPU) | C diff encoder |
|---|---|---:|---:|
| 80×22 | 480×264 | 43 ms | 0.4 ms |
| 120×34 | 720×408 | 108 ms | 0.8 ms |
| 160×45 | 960×540 | 204 ms | 1.4 ms |

**M1 — live scene → text, `bench --sink`** (p50 unless noted; "cap→bytes" = readPixels issued → bytes written):

| Backend | Grid | Emitted fps | Convert | Readback | cap→bytes | KB/frame |
|---|---|---:|---:|---:|---:|---:|
| half-block (Vulkan) | 160×45 | **59.1** | 2.3 ms | 5.8 ms | 9.7 ms | 64 |
| half-block (GL) | 160×45 | 55.2 | 2.5 ms | 6.3 ms | 10.8 ms | 63 |
| half-block (GL) | 288×81 | 47.7 | 7.3 ms | 14.7 ms | 26.2 ms | 178 |
| glyph-fit | 80×22 | 9.2 | 97 ms | 6.4 ms | 111 ms | 26 |
| aniterm v3.2 | 80×22 | **16.3–16.6** | 54 ms | 6.2 ms | 66–68 ms | 24 |
| aniterm v3.2 | 120×34 | 7.2 | 131 ms | 9.3 ms | 272 ms¹ | 55 |

¹ measured before predictive credits were added (frames then waited ~112 ms in the slot).

**M2 — interactive, in a pseudo-terminal** (`tools/pty_check.py` plays a kitty-protocol terminal: answers
probes, holds W with press/release events, drags the mouse in pixel mode, resizes 140×40 → 110×32, quits):

- half-block at full size 140×39: 56–57 emitted fps; resize recovery 140 ms (incl. 80 ms debounce).
- aniterm at 80×23 (auto-capped on CPU): 14.5 fps, capture→write p50 76 ms.
- Terminal restored every time (alt screen, cursor, kitty flags popped); no Sixel/Kitty-graphics/iTerm escapes.
- Input→write proxy p50 48 / p95 67 ms (half-block). This is inflated by the harness's slow pure-Python
  screen model back-pressuring the pty; run the demo in Ghostty for real numbers (printed on exit).

**Octant backend (added after the first test).** After the app's own render, a shader in the page copies the
framebuffer and, per cell, solves all 128 two-colour partitions of the 2x4 sub-cells in Oklab (exact least
squares, small simplicity penalty, pattern hysteresis against the previous frame). Only (2·cols)×rows RGBA8 —
glyph + fg + bg per cell — is read back, so the host just diff-encodes. 4× half-block's spatial detail:

| Backend | Grid | Emitted fps | Convert (host) | cap→bytes | Static scene |
|---|---|---:|---:|---:|---:|
| octant (Vulkan) | 174×37 | 57.6 | 0.2 ms | 7.1 ms | — |
| octant (Vulkan) | 288×81 | 53.2 | 1.0 ms | 10.8 ms | — |
| octant, calibration card, pty | 140×39 | 58.3 | 0.2 ms | 9 ms | ~450 B/frame |

**Small cells (`dots` sample grid).** Shrinking the terminal font is what makes the picture look right (more cells,
so each two-colour block is smaller), but at 3x7 px cells the grid is 812x179 = 145k cells and the original path ran
at 13-17 fps. With cells under 8 px wide the fitter now switches to one sample per octant dot (2x4 per cell, octants
only: the extra sprite glyphs cannot be drawn distinctly at that size), renders the scene at that raster (auto
`--sample-px`: up to one rendered pixel per device pixel of a dot, within a 2 MP budget), and the host encoder reuses
the terminal's current colours within the diff tolerance and draws each octant in whichever orientation (pattern or
inverse, fg/bg swapped) needs fewer colour changes (`tools/encoder_check.ts` replays the bytes in a terminal model and
checks every sub-cell). `--sampling auto|fine|dots` overrides the choice; `--param gpuprof=1` logs GPU time per
fitter pass to `.logs/page.log`. Courtyard scene, 812x179, Vulkan, `bench --sink`:

| | Emitted fps | GPU (readback wait) | Host encode | cap→bytes | KB/frame |
|---|---:|---:|---:|---:|---:|
| before (fine grid, 4x8 px/cell) | 13.2 | 45.9 ms | 13.4 ms | 64.5 ms | 1105 |
| dots grid, 2x4 px/cell | 55.4 | 9.3 ms | 3.1 ms | 14.5 ms | 554 |

**Moving around at that size (real Ghostty).** In Ghostty at 812x179 the bottleneck moved to the terminal: while
the camera moves ~30% of cells change per frame, ~80% of the bytes are colour escapes, and Ghostty drained ~16 MB/s,
so 0.6-1.5 MB motion frames blocked the writer for 30-50 ms and input waited behind them. Three changes:

* **Colour runs** (`decidePass` / `emitPass` in `src/backends/octant.ts`): written cells share the terminal's pen,
  so colours are planned as runs along the write order, kept while every member stays within the tolerance of the
  run's centre colour, and each octant is drawn in whichever orientation (pattern or inverse) extends the open runs.
  Same error bound, 15-20% fewer bytes. `src/backends/native/encode.c` is a byte-identical C twin of both passes
  (built on first use into `.cache/`, ~3 ms vs ~7 ms for JS at 812x179; `TT_NATIVE=0` forces JS;
  `bun tools/encoder_check.ts [--vary-tol | --compare DUMP_DIR]` checks both).
* **Rate control** (`src/pacing.ts`, now opt-in with `--pace auto`): each frame gets a byte budget, half of what the terminal
  drains over the delivered frame interval at its measured rate; the colour tolerance follows it (base 2, up to 24).
  Fast motion is drawn with coarser colours and refines within a few frames when the picture settles; writes no
  longer queue behind the terminal. The old pacing levels (fps cap, 256 colours, smaller grid) only act when rate
  control is maxed out.
* **Two frames in flight** (`src/sdk/bridge.ts`, `Session.pipelineDepth`): frame N+1 renders, fits and reads back
  while frame N travels and converts. With one in flight, credit -> next rAF -> GPU -> readback -> WebSocket took
  ~27 ms per frame, which alone capped the pipeline near 37-40 fps.

812x179, courtyard, autopilot camera moving the whole time, in a pseudo-terminal that drains a fixed 16 MB/s
(`--pace off` = previous behaviour; machine otherwise busy, so absolute numbers are lower than above):

| | fps | KB/frame p50 | capture→terminal p50 / p95 | colour tolerance p50 / p95 |
|---|---:|---:|---:|---:|
| `--pace off` | 22 | 543 | 77 / 111 ms | 2 / 2 |
| rate control + 2 in flight | 39 | 196 | 43 / 68 ms | 13 / 23 |

Pipelining alone, same load, no terminal (`bench --sink`): 23.5 → 47 fps.

The glyph table (`src/backends/octant-table.ts`) is generated from Aniterm's masks: 246 Unicode 16 octants /
block elements plus 10 quarter blocks, all drawn as built-in sprites by Ghostty and Kitty.

## Findings against the scope

1. **The core engineering bet works.** Async PBO readback of the default framebuffer captures exactly what a
   browser user sees (tone mapping + sRGB verified with the calibration card), and the readback, transfer and
   encoding legs are each a few ms at 160×45. The scope's M1 exit criterion is met; the 30 fps M2 gate is met
   with half-block at full terminal size, and 60 fps is reachable at 160×45 on an integrated GPU.
2. **Without CUDA, the neural backend is the bottleneck,** not capture or transport: ~16 fps at 80×22.
   The upstream 445 fps figure needs its CUDA Graph path; nothing here tests it. An NVIDIA box is required
   to evaluate the scope's 60 fps / ≤2 ms targets for the `aniterm` backend.
3. **R0 vs R1 preview:** on single frames of this scene, deterministic glyph-fit and frozen Aniterm look
   about equally sharp, and both clearly beat half-block at the same grid. Aniterm's claimed advantage is
   temporal stability (flicker), which needs the metric suite (static-region flicker, motion-compensated
   error) rather than screenshots. Worth measuring first, before any geometry-aware training.
4. **Upstream really does accept external frames.** `make_renderer()` + `DiffWriter.encode()` were enough
   for a ~200-line adapter with no patches; the closed loop (`sync_shown`) mirrors `play.py`. One wrinkle:
   `aniterm.baselines` imports `pyte` at module level, so the worker calls `soft_render` directly.
5. **Credit-based flow control matters.** One credit per frame, granted predictively (so the next frame
   arrives as the current conversion ends), removed ~40 ms of slot wait from the aniterm path.

## Not done yet (vs. the scope)

- CUDA/`GraphRenderer` path, `--compile`, pinned buffers — no NVIDIA GPU here.
- Real Kitty latency measurements and a 30-minute soak.
- Research workstream (aux buffers, datasets, metrics, R0–R6). `glyph-fit` + `aniterm` + the pty harness are
  the natural starting point for R0/R1.
- Existing-game integration (Stonewake, shooter), `run --url` for external apps, `captureTarget` is untested.
- CI and broader test coverage. The package/repo layout is flattened compared with §8.3.
