# Cellshade benchmarks

[Run Cellshade](README.md) · [Octant streams](#lossless-octant-streams) ·
[Live River](#live-river-octants) · [Terminal replay](#terminal-replay) ·
[Quality](#quality-comparison) · [Early experiments](docs/early-benchmarks.md)

These tests separate rendering and encoding, terminal throughput, live frame rate and picture
quality. The results come from one Linux laptop. Rasterminal led on the simple knot and small
Tokyo. Large Tokyo was close enough for the lead to change across sessions. The results
do not establish a universal speed ranking. Older reports use Cellshade's previous name,
`three-terminal`.

## Truecolor half-blocks

Median frames per second through text encoding, higher is better.

| Scene | Grid | Trials | Cellshade | Rasterminal | ratatui-3d | xRenderEngine |
|---|---|---:|---:|---:|---:|---:|
| Tokyo | 320×80 | 10 | 142.7 | 294.7 | — | — |
| Tokyo | 940×260 | 10 | 95.2 | 93.4 | — | — |
| Knot | 320×80 | 8 | 369.7 | 3352.0 | 433.0 | 425.1 |
| Knot | 940×260 | 8 | 141.5 | 797.9 | 65.1 | 167.6 |

These rates exclude terminal display. A dash marks an untested combination.

| Question | Run | Read |
|---|---|---|
| How quickly does a model become ANSI text? | `bun run bench:3d` | Frames per second through encoding, without a terminal |
| How quickly does a terminal consume the same text? | `bun run bench:terminals` | Milliseconds per frame to drain a batch, plus the stream hashes |
| Can the terminal actually draw the dots? | `scripts/bench-headless.sh bun run bench:terminals --check-glyphs` | Pattern matches and measured cell dimensions |
| How quickly does the whole application write moving Tokyo? | `bun run bench:terminals --live gltf` | Emitted FPS, capture-to-write p95, dropped frames and active tier |
| What survives conversion to glyphs? | [Quality comparison](#quality-comparison) | Structural similarity, temporal error and flicker |

Reference runs on 2026-12-12 used Arch Linux x86-64, kernel 7.1.8-arch1-3, i7-1185G7 (8 logical
CPUs), Intel Iris Xe, Mesa 26.1.8, Chromium 151.0.7922.173 with ANGLE Vulkan, Three.js r187 and
Bun 1.3.8. The CPU and integrated GPU share power and memory. Background load, cooling, terminal
versions and fonts all matter. Keep the raw samples, run on AC power, close other heavy workloads
and repeat on another day before interpreting small margins. [Reference data](benchmarks/reference.json)
includes per-trial times, model and stream hashes, and settings. Sustained tests reached CPU
thermal limits. The newer reports record load, CPU package temperature and a throttle counter
where available. Incomplete runs and one interrupted run during a competing workload are excluded.

## 3D to ANSI

Install Bun, Chromium, a C and C++17 toolchain, CMake 3.22+, make, curl, tar and sha256sum.
For the Rust adapters install Cargo and current stable Rust (xRenderEngine requires 1.94+).
Run from the project root. Builds are opt-in, local to `.cache/bench`, and use checksum-verified
source archives. The first setup needs the network. `JOBS=3` is the default build parallelism.

```bash
bun install
scripts/setup-bench.sh                 # Rasterminal and ratatui-3d, including generated knot
scripts/setup-bench.sh xre             # optional, xRenderEngine's source archive is about 118 MiB
bun run bench:3d --ratatui --xre --grid 320x80  --frames 300 --repeat 8
bun run bench:3d --ratatui --xre --grid 940x260 --frames 300 --repeat 8
```

Omit `--xre` to skip that dependency. For just the two Tokyo renderers, use
`scripts/setup-bench.sh rasterminal` and put [LittlestTokyo.glb](https://github.com/mrdoob/three.js/blob/dev/examples/models/gltf/LittlestTokyo.glb)
under `.eval/assets/`. Check the hash against the reference data. The model stays local.

```bash
python3 tools/verify_blocks.py .cache/bench/build/rasterminal
bun run bench:3d --grid 320x80  --frames 300 --repeat 10
bun run bench:3d --grid 940x260 --frames 300 --repeat 10
bun run bench:3d --grid 940x260 --frames 300 --repeat 6 --reference
```

Each command prints its report path under `.logs/`. Use `--out FILE` to set one, `--angle default`
for another Chromium driver or `--rasterminal PATH` to test another build. A custom build belongs in
a separate result set.

### Method

- The same rest-pose asset turns through 4 radians in 300 frames. All cameras orbit the bounds
  center, start at zero yaw and pitch, increment by 0.8/60 radians **before** each render, and
  use a 60° vertical field of view at twice the bounding radius. Fixed steps wait for the host
  configuration and loaded scene. Text output uses one raster sample per half-cell, 24-bit RGB,
  one column by two pixels per character, zero host tolerance and no adaptive quality.
- Cellshade uses the dedicated `turntable` scene and `--backend half-block --ss 1`, with
  antialiasing disabled and a 1000 FPS ceiling. The interactive octant demo remains independent.
  This test times its GPU, browser readback, local WebSocket, encoder and null writer. Rasterminal
  renders on the CPU and discards composed frames. The Rust renderers write UTF-8 into memory.
  No terminal, window refresh cap or model loading is in this timing.
- Rotate launch order each trial. Divide the frame count by the median full-loop seconds,
  including the first 30 frames for all engines. This accommodates Rasterminal's available
  combined timer. Its headline FPS covers rendering alone. The full-loop timer also counts
  encoding and is rounded to whole milliseconds. [Pinned benchmark source](https://github.com/PavolUlicny/rasterminal/blob/dba6d470bf6dc5830ea7ce91cd8d7bc5ff76d223/src/bench.cpp)
- Each comparison now builds the browser scene once and verifies its SHA-256 before each trial.
  This avoids intermittent stalls in Bun 1.3.8 during repeated cold builds. The browser bundle
  matched the original build byte for byte here. Earlier reports lack this hash.
- Match inputs and output resolution. Lighting, texture filtering, antialiasing details, edge
  coverage, color conversion and diff policies can produce different final images and byte counts.
  The only byte-for-byte cross-terminal comparison is the recorded replay below.

**Graphics protocols are excluded.** [Rasterminal](https://github.com/PavolUlicny/rasterminal#usage)
has separate interactive and benchmark selectors. The harness always passes
`--graphics blocks --bench-graphics blocks --color truecolor` along with `--lighting flat --no-ao`.
It requires one `present (blocks)` report, an encode timing, the requested raster, frame count
and a combined timer. Mixed, Kitty, Sixel, missing and partial reports fail. As an independent check,
`verify_blocks.py` (Python 3.11+) launches the interactive binary on two pseudoterminals advertising
Kitty and Foot. It checks for UTF-8 `▀`, truecolor SGR and zero image escapes. For a knot-only setup
append `--model .eval/assets/benchmark-knot.glb`.

All 58 retained Rasterminal timing reports passed the block-mode checks. All four interactive
traces across both models contained truecolor half-blocks and zero graphics commands.
Separate [PTY tests](tools/pty_check.py) of our animated Tokyo viewer exercised movement,
mouse drag, resize and quit under the Kitty profile. The half-block trace contained 187,674
block characters and zero octants. The octant trace contained 103,014 octant characters.
Both used text only and restored the cursor, keyboard mode and original screen on exit.

[ratatui-3d 0.1.0](https://github.com/limlabs/ratatui-3d#render-modes) uses `RenderMode::HalfBlock`
and its Crossterm backend. [xRenderEngine](https://github.com/ulpian/xRenderEngine/tree/7f17b093162ed329fc9cf9c0d9d635a7211689d2)
uses its row-parallel rasterizer, `HalfBlock` and diffing `Presenter`. The generated knot contains
16 unlit materials and 16,384 triangles. xRenderEngine consumes a sidecar with the same binary
positions and normals plus the sRGB palette. The runner compares that geometry with the GLB.
The Rust adapters check the first frame for the knot colors. They only run on this fixture to
avoid silently dropping Tokyo's compressed geometry or textures.

### What the faster half-block encoder changes

`--reference` adds the original JavaScript encoder with `TT_NATIVE=0`. In the six-trial 940×260
Tokyo run the median of per-trial median backend times fell from **11.80 ms to 0.83 ms** (14.2×).
The complete model-to-ANSI rate rose from **46.0 to 97.0 frames/s** (2.1×). In this run
Rasterminal reached 104.6 frames/s, reversing the order in the ten-trial comparison.

The native loop averages the same samples and emits the same cursor moves, foreground and
background SGR and UTF-8 glyphs as the TypeScript path. On the test GPU, three 60-frame
fixed-time captures of Tokyo at 320×80 produced the same RGBA hash. Re-encoding those captures
gave matching bytes and every decoded half-cell matched the source at zero tolerance.
To check this locally, start with a fresh dump directory. Dumping is for verification only.

```bash
dump=$(mktemp -d)
TT_DUMP="$dump" bun src/cli.ts bench --angle vulkan --scene turntable --backend half-block --ss 1 --grid 320x80 --frames 60 --fps 1000 --sink
bun tools/encoder_check.ts --compare "$dump" --tol 0
bun test
python3 tools/test_replay.py
```

### Additional references

`--octant` adds the project's 2×4 GPU fitter at one sample per dot. It consumes four times as
many source pixels as `--ss 1` half-blocks. The result still has two colors per cell. The
additional positions represent the shape of the boundary between those colors.

```bash
bun run bench:3d --grid 320x80  --octant --reference --frames 300 --repeat 8
bun run bench:3d --grid 940x260 --octant --reference --frames 300 --repeat 8
```

| Tokyo grid | Rasterminal half-block | Our JS half-block | Our native half-block | Our octant | Octant source |
|---|---:|---:|---:|---:|---:|
| 320×80 | 277.5 | 120.6 | 150.7 | 122.8 | 640×320 |
| 940×260 | 112.9 | 48.6 | 101.3 | 68.9 | 1880×1040 |

Each row reports frames per second for one eight-trial rotation. The two-engine runs above use a
different rotation. Both are included to make the timing variability visible. At 940×260 the
median octant frame used 759,318 ANSI bytes against 846,834 for our half-block frame. More
samples do not necessarily mean more bytes. The two modes fit different glyphs and use different
diff encoders. The same trend held at 320×80 with 85,525 and 88,102 bytes respectively.

[tty-3d](https://github.com/nirholas/tty-3d) 0.1.0 has a 45° field of view, custom lighting,
automatic framing and full text repaints. With the same knot and angular speed in Node 22.23.0
it reached 91.9 and 12.0 frames/s at the two respective grid sizes. The adapter uses
`ColorMode.TRUECOLOR` and checks the whole first frame for half-blocks and SGR. Its timing
includes conversion of every returned string into a UTF-8 buffer.

```bash
scripts/setup-bench.sh tty-3d
node tools/bench-tty3d.mjs --grid 320x80  --frames 300 --repeat 3
node tools/bench-tty3d.mjs --grid 940x260 --frames 300 --repeat 3
```

## Lossless octant streams

The comparison against `c81b59a` uses the same fitted frames for both builds at zero
tolerance. All 1,082 frames passed, covering 181,040,076 cells. The browser messages
reconstructed byte for byte. Replaying each ANSI stream through its Fast parser gave
the expected glyphs and visible RGB values, allowing complementary octants with
exchanged colours. The native and JavaScript encoders also agreed byte for byte.
The original two-colour fit of the game pixels is unchanged.

Each percentage is a reduction from the corresponding stream in the saved build.
**Wire** includes the 48-byte frame header between Chromium and Bun. **Regular** and
**Fast** measure the picture's UTF-8 and ANSI bytes, excluding the HUD, clear and
synchronization wrappers. A session uses one of those two terminal paths. Fast
previously padded RGB components to three digits. Regular already used compact
decimals. [Exact totals and SHA-256 hashes of the fitted inputs](benchmarks/octant-streams.json)

| Recording | Cells | Frames | Wire | Regular | Fast |
|---|---|---:|---:|---:|---:|
| Littlest Tokyo | 640×177 | 72 | 28.4% | 0.5% | 14.5% |
| Robot Expressive | 640×177 | 72 | 45.4% | 1.1% | 44.4% |
| Ferrari | 640×177 | 72 | 53.8% | 0.5% | 19.1% |
| Collision World | 640×177 | 72 | 58.0% | 0.5% | 10.9% |
| Rotating knot | 640×177 | 72 | 33.9% | 7.4% | 72.9% |
| Calibration card | 640×177 | 72 | 34.0% | 2.6% | 72.7% |
| Courtyard | 640×177 | 72 | 46.9% | 1.3% | 28.1% |
| Littlest Tokyo, fine sampling | 192×54 | 72 | 20.0% | 0.2% | 11.7% |
| Courtyard walk | 1219×315 | 70 | 46.0% | 1.4% | 33.8% |
| Courtyard turn | 1219×315 | 70 | 36.0% | 1.8% | 59.4% |
| River opening | 960×266 | 150 | 70.0% | 0.8% | 17.3% |
| River in motion, size 1 | 960×266 | 72 | 59.2% | 1.5% | 16.4% |
| River in motion, size 1.5 | 640×177 | 72 | 61.9% | 1.6% | 15.6% |
| River in motion, size 2 | 480×133 | 72 | 61.7% | 1.6% | 15.3% |

The first eight recordings and River opening used fixed steps of 1/60 s. The three
River motion clips (`late-1`, `late-1.5`, `late-2`) began 11 seconds into live runs.
Every replay includes its first full frame. On size 1.5 the mean wire message fell
from 906,288 to 345,685 bytes and Fast's mean picture from 3,965,432 to 3,346,054 bytes.
The extra arithmetic and variable-width number parsing cost CPU time. In four
alternating replays of the 72-frame size 1.5 clip, median CPU time on the thread
encoding and parsing Fast ANSI rose from 2.45 to 3.05 ms per frame. That comparison
excludes the first two frames of each pass, browser transport and GPU drawing.
Measure live FPS separately, especially when the GPU or another job limits throughput.

On a private Weston display, nine pairs of Fast screenshots matched byte for byte
across the two builds. Each size used a River frame from its own recording, a sparse
update and a chart of every fitted glyph. Separately, 16 fixed-step Tokyo frames gave
the same fitted-data hash with full messages, changed pairs and the new encoding.
External terminals can rasterize the same glyphs differently.

### Replaying a recording

Use an empty output directory for each recording. This example uses the included
world scene. To test a local glTF asset, replace `--scene world` with
`--scene gltf --param model=LittlestTokyo.glb`. Use `--scene calibration` to record
the calibration card without any assets.

```bash
mkdir -p .eval/dumps .cache
clip=$(mktemp -d .eval/dumps/world-XXXXXX)
TT_DUMP="$clip" bun src/cli.ts bench --angle vulkan --scene world --backend octant --sink --grid 640x177 --sampling dots --sample-px 1 --frames 72
bun tools/encoder_check.ts --compare "$clip" --tol 0 --fast
bun run bench:streams "$clip"
```

With no paths, `bench:streams` checks recordings in `.eval/dumps/`. It compares the
pair codec to the current wire format and reports both terminal sizes. To compare
against another build, point `--baseline` at a trusted source tree. This loads that
tree's TypeScript and native code. Both builds need a C compiler. No browser or
graphical session is needed for replay.

```bash
base=$(mktemp -d .cache/stream-base-XXXXXX)
git archive c81b59a src | tar -x -C "$base"
bun run bench:streams --baseline "$base" --out .logs/streams.json "$clip"
```

## Live River octants

The [bundled game](examples/river/index.html) matches the `htmlSha256` in the
[reference runs](benchmarks/river-octants.json). If you supply a different build with
`--html PATH`, compare `workload.htmlSha256` before comparing results.

To check the current size 1.5 build on a 1920×1080 display, look for a 640×177 grid.
The HUD counts writes in the last second. The report averages the rate after warm-up.
`ms.frameInterval` describes spacing between writes. `ms.unpack` separates browser
frame reconstruction from queue time. On Linux, `workload.cpuPressurePercent` measures
the fraction of the run with at least one runnable task waiting for CPU system-wide.
It includes other applications. A fixed FPS cap does not guarantee the machine can
sustain that rate.

```bash
bun src/cli.ts bench --scene river --angle vulkan --term fast --font-size 1.5 --seconds 30 --stats .logs/river-640x177.json
```

### Earlier live comparison through c81b59a

The fast window receives UTF-8 glyphs and truecolor ANSI. On the i7-1185G7 and Iris Xe laptop
above, the same game build ran in a private 1920×1080 Weston GL display on battery. Each row
compares two 10-second runs per build, alternating the order across pairs. Size 1 ran in the
order baseline, updated, updated, baseline. Size 2 used the opposite order. The baseline was
`f1a442c`. [Individual runs, timing samples and hashes](benchmarks/river-octants.json)

| Font size | Cells | Game pixels | Baseline FPS | Updated FPS | Capture to terminal p50 | Capture to terminal p95 |
|---|---|---|---:|---:|---:|---:|
| 1 | 960×266 | 1920×1064 | 13.90 | 22.02 | 102.0 → 87.8 ms | 130.4 → 110.3 ms |
| 2 | 480×133 | 960×532 | 31.14 | 37.82 | 42.0 → 36.3 ms | 59.4 → 51.3 ms |

FPS is the mean emitted rate after warm-up. Each latency column averages the two runs' percentiles.
The latency clock starts when the game finishes submitting its draw commands and stops when the
terminal write returns. Physical refresh and input-to-photon latency require separate measurement.
All 2,057 received frames were emitted at zero tolerance. Power and background load affect these results.

```bash
scripts/bench-headless.sh bun src/cli.ts bench --scene river --angle vulkan --term fast --font-size 1 --seconds 10 --stats .logs/river-1.json
scripts/bench-headless.sh bun src/cli.ts bench --scene river --angle vulkan --term fast --font-size 2 --seconds 10 --stats .logs/river-2.json
```

For a separate timing run, add `--param gpuprof=1`. Check `.logs/page.log` for 60-frame averages.
On supported GPUs the timer queries cover the game, fit passes and GPU readback. Fence age
includes earlier work waiting on the GPU. The log also reports the time spent copying the
signaled buffer into JavaScript and how often a newer capture was already in flight.

During development the game used about 40 ms of GPU time per frame at size 1, the octant
passes about 4 ms, and the terminal draw about 0.6 ms. Disabling the final window draw while
keeping ANSI parsing raised throughput from 20.2–21.4 to 23.4 FPS. Using one GPU readback slot
dropped it to 14.7 FPS. In a separate run, alternating the window swap between the main thread
and a helper gave 20.44 and 20.68 completed swaps per second respectively. The main thread
keeps ownership of the GL context.

About 96% of cells changed in motion. A one-bit-per-cell mask alone costs 1.56% of a complete
eight-byte-per-cell frame. That leaves little room for savings from skipping whole cells on the GPU.
The newer browser codec can also represent small changes within those cells.

For an exact replay, save the fitted cells in an empty directory. The following recording uses
about 300 MiB. The checker compares the native and JavaScript compact encoders byte for byte,
then independently decodes the local ANSI stream and checks its glyphs and visible RGB values.
All 150 River frames passed, along with 70 walking and 70 turning frames from the courtyard.
Nine pairs of screen captures also matched byte for byte across a River frame, a sparse update
and a glyph chart at sizes 1, 1.5 and 2.

```bash
TT_DUMP=.eval/dumps/river-960x266 bun src/cli.ts bench --scene river --angle vulkan --sink --grid 960x266 --sampling dots --sample-px 1 --frames 150
bun tools/encoder_check.ts --compare .eval/dumps/river-960x266 --tol 0 --fast
```

## River encoder comparison

The game runs in Chromium from `examples/river/index.html`. Both encoders receive the same recorded
frames. This isolates the conversion from game pixels to text. Rasterminal's model loader and 3D
renderer do not run the game. The adapter calls the pinned [Framebuffer implementation](https://github.com/PavolUlicny/rasterminal/blob/dba6d470bf6dc5830ea7ce91cd8d7bc5ff76d223/src/terminal/framebuffer.cpp)
with `GraphicsBackend::Blocks` and `ColorMode::TrueColor`. There is no graphics protocol negotiation.

```bash
scripts/setup-bench.sh blocks
bun src/cli.ts capture --angle vulkan --scene river --raster 1x2 --grid 480x133 --frames 180 --out .eval/river-480x133
bun run bench:blocks --dataset .eval/river-480x133 --repeat 8
```

Every frame advances the game by 1/30 second. The verifier decodes the complete ANSI streams,
including updates that skip cells, and checks both halves against the original RGB values. All
166,752,000 samples per encoder matched across the four sizes. The timer starts after loading
the frames into memory. Each engine runs eight times in alternating order. The table gives the
median of mean encoding times after dropping 30 warm-up frames per run. Preparing Rasterminal's
packed framebuffer from bottom-up RGBA is timed separately. The live demo includes that step.

| Cells | Game pixels | Our half-block ms | Rasterminal ms | Rasterminal preparation ms | Our bytes/frame | Rasterminal bytes/frame |
|---|---|---:|---:|---:|---:|---:|
| 320×90 | 320×180 | 0.420 | 0.768 | 0.134 | 1,022,586 | 969,028 |
| 480×133 | 480×266 | 0.786 | 1.559 | 0.206 | 2,255,955 | 2,138,423 |
| 640×180 | 640×360 | 1.412 | 3.043 | 0.396 | 4,058,551 | 3,848,012 |
| 960×266 | 960×532 | 3.156 | 6.193 | 0.768 | 8,960,269 | 8,497,493 |

At 480×133 the native Cellshade encoder used about half as much time. Rasterminal sent
5.2% fewer bytes. The [trial means and stream hashes](benchmarks/river.json) cover both stages.
For a visual comparison use the [live switch commands](docs/rendering.md#comparing-river-renderers). At this grid the
default octant mode samples 960×532 and fits a two-color pattern to each cell. It is a separate
quality setting from the 480×266 half-block test.

### River terminal replay

```bash
bun tools/termbench.ts --term fast    --font-size 2 --blocks .eval/river-480x133 --repeat 4
bun tools/termbench.ts --term ghostty --font-size 2 --blocks .eval/river-480x133 --repeat 4
```

The terminal test prepares and verifies both streams before timing. It replays one full paint
and then times 30 updates or the remaining capture if shorter. The order alternates each round
within one window. At font size 2 on the 1920×1080 test display, the fast window used 4×8 px
cells and Ghostty used 2×4 px cells. Both replays address 480×133 cells. Each encoder's byte
stream matched across windows by SHA-256.

| Stream | Fast window, ms/frame | Ghostty 1.3.1, ms/frame |
|---|---:|---:|
| Our half-block | 3.25 | 140.12 |
| Rasterminal half-block | 2.92 | 137.66 |

These are median times to drain the text batches per frame on the private display. The fast
window waits for GL work to finish. Ghostty acknowledges a DA1 query after the batch. Neither
measurement counts physical screen refreshes. The original game, readback and encoder are
outside this timer. The difference between the two streams on Ghostty is small compared to
the variation between batches.

## Terminal replay

Seven external emulators ran one at a time inside a private 1920×1080 Weston 15.0.1 headless
display using the Intel GL renderer. XTerm used Xwayland. The helper creates a temporary runtime,
configuration directory and D-Bus session. It enables Weston's screen capture facility only for
`--check-glyphs` on that private display. No system settings are changed. The first motion run
needs Chromium and Vulkan to capture the two courtyard paths if the local recordings are absent.
The fast window also needs the dependencies in the [README](README.md#fast-terminal).

```bash
# Directly in any supported interactive TTY, or launch just the selected installed apps.
bun tools/termbench.ts --term current --motion --grid 80x24 --repeat 5
bun run bench:terminals --terms ghostty,alacritty,kitty,foot --grid 160x40 --repeat 5

# All seven emulators and our separate fast window, with Weston, dbus-run-session and Xwayland.
scripts/bench-headless.sh bun run bench:terminals --grid 320x80 --repeat 5 --check-glyphs
scripts/bench-headless.sh bun run bench:terminals --grid 320x80 --repeat 5 --glyphs halfblock
scripts/bench-headless.sh bun run bench:terminals --grid 80x24 --font-size 8 --repeat 1 --check-glyphs
```

The optional chart uses `weston-screenshooter` and `.venv/bin/python` with NumPy and Pillow.
A system with working terminal packages needs no compatibility directory. On the test laptop
some new packages needed shared libraries absent from the base system. For this checkout only,
prefix the Weston commands with `LD_LIBRARY_PATH="$PWD/.cache/bench/compat${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"`
to use the locally extracted, package-checksum-verified libraries.

Each batch starts with an untimed full paint, followed by 60 timed motion frames centered on a
crop of the same 1219×315 recording. The table uses the median of five batch means at font size 3.
The runner checks SHA-256 over the full paint, all updates, synchronized-output markers and resets.
A window that cannot fit the requested grid fails. The second stream tier projects the recording
onto the restricted `halfblock` glyph set. It changes the picture and has its own reference hashes.
It is distinct from the 3D half-block backend in the first test.

| Terminal | Cell px | Octant walk / turn (ms) | Restricted walk / turn (ms) | Patterns at size 3 / 8 |
|---|---:|---:|---:|---:|
| Ghostty 1.3.1 | 2×5 | 5.61 / 6.75 | 4.58 / 5.75 | 256 / 256 |
| Alacritty 0.17.0 | 2×7 | 2.00 / 2.51 | 1.72 / 2.17 | 28 / 113 |
| Kitty 0.51.1 | 3×8 | 2.08 / 2.64 | 2.05 / 2.08 | 255 / 256 |
| Foot 1.28.0 | 2×7 | 1.39 / 1.79 | 1.12 / 1.34 | 252 / 254 |
| WezTerm 76b606ec | 2×6 | 18.54 / 92.67 | 12.19 / 18.28 | 256 / 256 |
| Xfce Terminal 1.2.0 | 2×7 | 3.99 / 4.65 | 3.12 / 3.60 | 252 / 256 |
| XTerm 411 | 4×7 | 70.05 / 70.86 | 59.72 / 52.25 | 1 / 11 |
| Fast window, separate reference | 6×12 | 0.45 / 0.50 | 0.47 / 0.54 | 256 / 256 |

**Read speed and accuracy together.** The independent chart draws 256 black-and-white patterns
and samples the center of each of the eight dots from a compositor screenshot. One wrong dot fails
a pattern. The two columns of counts are each out of 256. Cell rounding, fonts, fallback, missing
glyphs and antialiasing all affect the score. Even the two plain horizontal halves missed on this
XTerm setup. The chart tests one particular configuration and says little about other font sizes,
other fonts or color precision. It does not change the application's automatic tier selection.

An external batch ends when the terminal answers a DA1 query. It may coalesce many updates
before a repaint. The fast window parses the same bytes in-process without a PTY, then waits
for `glFinish`. Keep it separate from the emulator ranking. These are **throughput** measurements.
For displayed FPS, put a distinct frame number or binary tag in a fixed text row, film the actual
monitor faster than its refresh rate and count distinct complete frames, including skipped IDs
and repeats. For input latency, film the input signal and first corresponding change together.
See also [vtebench's scope](https://github.com/alacritty/vtebench) for parser benchmarks.

## Live Tokyo

```bash
scripts/bench-headless.sh bun run bench:terminals --live gltf --grid 320x80 --frames 180 --repeat 3
bun src/cli.ts bench --angle vulkan --term ghostty --scene gltf --grid 320x80 --seconds 15 --fps 1000
```

The matrix requests truecolor and automatic glyph selection with the octant backend, `dots`
sampling, one pixel per sample, zero tolerance and pacing disabled. It waits for model loading
and advances time by 1/60 s per submitted frame. There is one frame in flight. The per-trial live
rates and latency percentiles discard the first 30 frames. The latency interval starts at GPU
readback submission and ends after the host write. Different glyph tiers and cell aspect ratios
produce different images, so use this as a compatibility and responsiveness check. The second
command exercises ordinary elapsed-time animation and the interactive scheduling policy.

Median over three 180-frame trials per terminal. The last column sums host-side drops across all three.

| Terminal | Active glyph tier | Emitted frames/s | p95 capture-to-write (ms) | Host drops |
|---|---|---:|---:|---:|
| Ghostty | octant | 87.00 | 19.61 | 0 |
| Alacritty | quadrant | 70.40 | 18.72 | 0 |
| Kitty | octant | 92.22 | 12.08 | 0 |
| Foot | legacy13 | 64.89 | 20.87 | 0 |
| WezTerm | legacy13 | 65.64 | 20.45 | 0 |
| Xfce Terminal | quadrant | 64.23 | 30.29 | 0 |
| XTerm | quadrant | 32.65 | 55.12 | 0 |
| Fast window | octant | 90.23 | 15.07 | 0 |

## Quality comparison

Use the same captured RGBA inputs for converters that have no equivalent 3D camera. The following
measurements use 24 frames each from animated Tokyo, the walking courtyard and the static-camera
courtyard. The source was 1280×640 at 30 simulated steps per second, fitted into 160×40 text cells.
See [metrics.py](tools/eval/metrics.py) for reconstruction and definitions.

| Fitter | Luma SSIM ↑ | Edge F1 ↑ | Temporal error ↓ | Flicker ↓ |
|---|---:|---:|---:|---:|
| Cellshade GPU, fine grid | 0.8863 | 0.8585 | 2.8244 | 0.253% |
| Chafa 1.18.3 symbols | 0.8798 | 0.8127 | 2.7342 | 0.363% |
| Aniterm GlyphNet, pinned CPU version | 0.8609 | 0.7446 | 2.9132 | 0.239% |

The GPU fitter scored highest for structure and edges, Chafa had lower temporal error, and
Aniterm had the lowest share of changing cells where the input was nearly still. These scores
compare reconstructions with the source image. They do not guarantee identical pixels in a font.
This test uses fine-grid fitting, separate from the small-cell `dots` path and the 1×2 engine test.

[Chafa](https://hpjansson.org/chafa/ref/chafa-ChafaCanvas.html) runs with
`CHAFA_PIXEL_MODE_SYMBOLS`, truecolor, the project's 306 allowed code points and four CPU threads.
The harness sends its cells through the same host encoder. The GPU measures the isolated fit between
GPU completion waits. Chafa measures the pixel-to-symbol call. Neither includes the terminal.
[Aniterm at the project's pinned revision](https://github.com/cheese-cakee/aniterm/tree/35819ce6b094ddb929b8c58523724a2cc617d94f)
uses its own glyph masks, a 6×12 input per cell and its CPU inference path. The implementations
use different hardware and different preprocessing. These are quality measurements, unsuitable
for ranking full 3D engine speed or current Aniterm GPU performance.

```bash
# Requires the optional Python worker setup for Aniterm. For the other two
# fitters, .venv with numpy and pillow suffices, plus libchafa and pkg-config for Chafa.
scripts/setup.sh
dataset=.eval/bench-frames
bun src/cli.ts capture --angle vulkan --grid 160x40 --raster 8x16 --frames 24 --scene gltf --param model=LittlestTokyo.glb --out "$dataset/tokyo"
bun src/cli.ts capture --angle vulkan --grid 160x40 --raster 8x16 --frames 24 --scene world --out "$dataset/world-walk"
bun src/cli.ts capture --angle vulkan --grid 160x40 --raster 8x16 --frames 24 --scene world --param cam=static --out "$dataset/world-static"
bun tools/eval/run.ts --dataset "$dataset" --angle vulkan --name three-bench --tolerance 0 --no-halfblock
bun tools/eval/run.ts --dataset "$dataset" --chafa --threads 4 --name chafa-bench --tolerance 0 --no-halfblock
.venv/bin/python tools/eval/aniterm_eval.py --dataset "$dataset" --name aniterm-bench --threads 4 --backends aniterm --exact
```

## Other machines and VMs

Export once on the reference system and copy the directory with `tools/replay.py`. A guest can
then test its own terminal with only Python 3 and a POSIX TTY. The files contain ANSI text. Replay
only trusted fixtures. The script verifies the SHA-256, frame count, UTF-8 and allowed controls.
It rejects Kitty graphics, Sixel and OSC commands. Hashes show that two machines used the same
stream. A modified manifest can also have new hashes, so verify against the original.

```bash
bun tools/termbench.ts --motion --grid 80x24 --export .logs/replay
python3 tools/replay.py .logs/replay --verify-only
python3 tools/replay.py .logs/replay --repeat 5 --out result.json
```

- Run locally inside each test terminal. Use the same driver on both ends of the comparison.
  Record terminal build, font, measured cell pixels, grid, locale, refresh rate, OS, CPU/GPU,
  driver, power profile, stream hashes and whether a multiplexer, SSH or WSL is involved.
  Treat each additional transport as its own test. A missing DA1 reply prevents a valid timing.
- Use native machines for speed claims. A VM is useful for checking packaging, glyphs and protocol
  support. In a VM record vCPU, virtual graphics device, acceleration and renderer string. A
  [QEMU virtio-gpu backend](https://www.qemu.org/docs/master/system/devices/virtio/virtio-gpu.html)
  may use software 3D or translate guest rendering calls. Keep those results separate.
  On Windows, a WSL replay measures the WSL-to-terminal path. Only the Linux host was tested here.
- To add another engine, first force Unicode and truecolor, inspect the output and count real
  rendered frames. Match the model hash, raster, FOV, pose, step, grid and timing boundary. Publish
  exceptions and raw samples. Keep ASCII, Braille, fixed palettes, different shading workloads,
  image protocols, video conversion and render-only microbenchmarks out of the matched table.
