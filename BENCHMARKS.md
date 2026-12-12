# Cellshade benchmarks

[Run Cellshade](README.md) · [Chromium vs Fast](#chromium-vs-fast) · [Scaling at size 1](#scaling-at-size-1) · [Octant streams](#lossless-octant-streams) ·
[Live River](#live-river-octants) · [Terminal replay](#terminal-replay) ·
[Quality](#quality-comparison) · [Early experiments](docs/early-benchmarks.md)

## Chromium vs Fast

The primary benchmark measures **added milliseconds per frame** and **the percentage
of Chromium FPS retained** in a text terminal. It compares standalone Chromium
with the same scene going through the GPU fitter, asynchronous readback,
WebSocket, ANSI encoder, parser and Fast window.

### Frame transfer in Fast

The default worker with three credits delivered higher throughput in both
launch orders for all three scenes. The extra credit also increased median
capture-to-terminal latency. River already used this default.

| Scene | Direct, 2 credits (FPS) | Worker, 2 credits (FPS) | Default (FPS) | Default added ms/frame vs Chromium | FPS retained | Extra capture latency vs direct |
|---|---:|---:|---:|---:|---:|---:|
| River, hour 17.8 | 21.2 | 20.6 | 21.7 | 5.09 | 88.9% | 11.6 ms |
| Littlest Tokyo | 60.4 | 64.0 | 69.3 | 4.66 | 67.7% | 3.6 ms |
| Courtyard | 76.2 | 77.3 | 88.5 | 5.81 | 48.5% | 4.5 ms |

These medians use two passes per scene on an i7-1185G7 with Iris Xe on AC
power. One pass ran standalone Chromium followed by the three Fast modes in
table order. The other reversed that sequence. Each pass used the same
Chromium reference for all three modes. The third credit improved throughput
in all six comparisons with the two-credit worker. At two credits, the
worker alone gave mixed results.

The [per-pass measurements](benchmarks/frame-transfer.json) include five
earlier passes excluded because of competing CPU workloads. Fast emitted
all 15,674 received frames in the six lower-load passes, including warm-up.
CPU pressure during Fast ranged from 4.3% to 10.8%. Thermal throttling
continued, so small differences may vary on repeat runs.

### Transfer experiments

**Keep the existing defaults.** Worker packing and delayed credit use each helped
Tokyo in this run, but neither consistently preserved latency and throughput
across the three scenes. Each cell below gives Fast FPS and median
capture-to-terminal latency in milliseconds. Compare within each row.

| Scene | Page packing | Worker packing | Page + adaptive credits | Worker + adaptive credits |
|---|---:|---:|---:|---:|
| River, hour 17.8 | 22.37 / 83.38 | 22.07 / 85.69 | 20.93 / 79.31 | 19.83 / 84.34 |
| Littlest Tokyo | 59.37 / 38.19 | 62.68 / 36.94 | 66.07 / 31.26 | 57.34 / 36.94 |
| Courtyard | 89.64 / 27.29 | 74.79 / 35.21 | 80.65 / 29.52 | 78.91 / 30.96 |

All four modes use a socket worker, two PBOs and a three-credit limit. The
adaptive option delays spending a credit while there is still work in flight.
On River with page packing this recovered 4.07 ms at a cost of 1.44 FPS.
Moving compression into the worker trades a copy of the packed message for
a copy of the entire 2.04 MB grid into worker WASM on compression attempts.
Page packing averaged about 0.85 MB per socket message for River and 0.32–0.34 MB
for Tokyo and Courtyard. Transferring buffer ownership itself needs no second
copy of the payload.

The [per-pass data](benchmarks/transfer-experiments.json) includes CPU pressure,
temperature, throttling, transfer times, p95 latency and drops. The rows are
medians of two passes in opposite launch order on the i7-1185G7 / Iris Xe on AC,
with a private Weston display and the same Fast settings as the Chromium comparison.
Each run warmed up for 3 seconds and measured 9 seconds. All 15,555 received
frames were emitted. CPU pressure ranged from 6.3% to 37.5%, with the peak
during Courtyard worker packing. That mode ranged from 55.65 to 93.92 FPS.
Keep both passes in view. These Fast-only comparisons have different loads from
the earlier Chromium pairs and cannot establish a new Chromium gap.

#### Sparse readback

A second series kept page packing and compared full reads against a GPU
change mask and a predicted rectangle. Full reads cost 2,042,880 bytes per
frame. GPU bytes include masks and any retries. These are medians from two
passes in reverse order, each with 2 seconds of warm-up and 6 seconds timed.

| Scene | GPU bytes/frame with mask | Full → mask FPS | Full → mask p50 (ms) | Full → mask p95 (ms) |
|---|---:|---:|---:|---:|
| Calibration, moving marker | 52,297 | 109.08 → 115.04 | 17.20 → 12.58 | 25.80 → 21.47 |
| Littlest Tokyo | 929,830 | 55.06 → 53.30 | 40.12 → 39.65 | 55.21 → 60.10 |
| Courtyard | 2,059,200 | 76.97 → 74.94 | 31.25 → 30.92 | 44.67 → 44.15 |

Localized motion on the calibration card cut readback by 97.4% and lowered
latency in both passes. Tokyo cut readback by 54.5%, but its p95 rose on
aggregate. Courtyard needed the entire grid plus the 16,320-byte mask.
The shader, CPU reconstruction and occasional extra fence can outweigh the
transfer savings. All 7,546 received frames were emitted in this series.

For exactness, fixed-step captures of 225 calibration frames at 319 × 89
(including a marker wrap) and 40 Tokyo frames at 960 × 266 matched the full
readback byte for byte with both page and worker packing. The recording
hashes are in the [same report](benchmarks/transfer-experiments.json).

Use the [transfer options](docs/rendering.md#transfer-experiments) independently
or together. To test a latency budget, substitute the p50 of a local control run
for the example limit below.

```sh
bun run bench:chromium --scene world --param workerPack=1
bun run bench:chromium --scene river --param adaptiveCredits=1
bun run bench:chromium --scene gltf --param model=LittlestTokyo.glb --param gpuDiff=1 --max-capture-ms 40
```

#### Adaptive sparse readback

For localized motion, try `--param gpuDiff=auto`. The predictor can read
two separate areas in one PBO, verify both against the GPU mask and fetch
the mask and partial pixels together. It temporarily stops checking for
changes when the predicted area is large or the prediction misses repeatedly.
Full readback remains the default.

The calibration scene now accepts `--param markers=2` to move two blocks
in opposite directions near opposite edges. One bounding rectangle often
includes most of the unchanged image between them. The table gives the
median of two passes per mode on battery, each with two seconds of warm-up
and six seconds timed. Each pass used a fresh browser for each mode.
The second pass reversed the order. The page packed the frames and the
worker sent them with three credits. All runs used Fast at size 1, zero
tolerance, no pacing and the same 120 FPS cap.

| Markers | Readback | GPU bytes/frame | FPS | Capture p50 (ms) | Capture p95 (ms) |
|---|---|---:|---:|---:|---:|
| One | Full | 2,042,880 | 107.44 | 16.20 | 19.71 |
| One | Single rectangle | 51,638 | 107.81 | 14.41 | 18.49 |
| One | Adaptive | 48,718 | 108.70 | 12.28 | 16.85 |
| Two | Full | 2,042,880 | 106.73 | 16.54 | 20.39 |
| Two | Single rectangle | 993,447 | 106.92 | 17.04 | 22.65 |
| Two | Adaptive | 73,130 | 107.42 | 13.76 | 18.42 |

With two markers, adaptive readback reduced requested bytes by 96.4%
against full readback and 92.6% against a single rectangle. Both latency
percentiles improved in both orders. The FPS differences were small.
For fixed-step validation, 225 two-marker frames at 319 × 89, 40 Tokyo
frames at 960 × 266 and 70 Courtyard frames at 321 × 91 matched full
readback byte for byte using both packers.

In Courtyard the adaptive mode used the comparison shader on 63 of 1,158
frames. It requested about 0.04% more bytes than full readback, including
probes. In an offline replay of 150 River frames, the predictor checked five
masks and selected full reads throughout. The replay computed each mask on
the CPU from consecutive fitted frames and used one capture at a time.
It provides no live timing measurement.

Tokyo's adaptive reads averaged about 0.935 MB per frame across both series,
a 54% reduction. CPU pressure varied from 13% to 68% during Tokyo and 9%
to 44% during Courtyard. Tokyo's median capture latency went from 53.5 to
68.2 ms in the first comparison and from 70.9 to 62.3 ms in the repeat.
This variation makes the latency and throughput effects in those scenes
inconclusive. All 16,198 frames received across the live comparisons were
emitted. The [per-pass results and recording hashes](benchmarks/sparse-readback.json)
include both Tokyo series.

Compare the modes with the same camera, power source and display settings.

```sh
for mode in 0 1 auto; do
  bun run bench:chromium --scene calibration --param markers=2 --param gpuDiff="$mode"
done
```

### Original baseline

| Scene | Added ms/frame | Range across pairs (ms) | FPS retained | Chromium ms/frame (FPS) | Fast ms/frame (FPS) |
|---|---:|---:|---:|---:|---:|
| River, hour 17.8 | 5.46 | 5.35–5.56 | 87.9% | 39.62 (25.2) | 45.08 (22.2) |
| Littlest Tokyo | 7.78 | 7.53–8.03 | 55.2% | 9.60 (104.2) | 17.38 (57.6) |
| Courtyard | 8.47 | 7.88–9.07 | 36.2% | 4.80 (208.5) | 13.28 (75.4) |

Each row shows medians of two pairs on an i7-1185G7 and Iris Xe laptop on AC power.
Repeating the default command on battery gave the following separate results.

| Scene on battery | Added ms/frame | Range across pairs (ms) | FPS retained | Chromium ms/frame (FPS) | Fast ms/frame (FPS) |
|---|---:|---:|---:|---:|---:|
| River, hour 17.8 | 3.27 | 3.12–3.41 | 93.1% | 43.91 (22.8) | 47.18 (21.2) |
| Courtyard | 6.75 | 6.73–6.78 | 42.6% | 5.01 (199.7) | 11.76 (85.0) |

These baseline runs used the transfer worker only for River. For the original
courtyard and Tokyo configuration, use `--param frameWorker=0`. Fast emitted
all 8,227 received frames across ten runs, including warm-up.
[Per-pair results](benchmarks/chromium.json) include launch order, frame counts,
intervals, driver, source hashes and host load. These are short runs on one machine.
The range shows both observations. Background load, cooling and clock speeds also
varied, so the difference between sessions cannot be attributed to power alone.

River already took about 40 ms per frame in standalone Chromium. The courtyard
took under 5 ms. An extra few milliseconds therefore costs a much larger fraction
of the courtyard's FPS. Even at Fast's 120 FPS ceiling, the courtyard could retain
only about 58% of its 208.5 FPS baseline. The gap includes the ceiling and how much
rendering overlaps with transfer and output. Adding individual stage times would
count overlapping work twice.

### Running the comparison

Install Bun, Chromium, [Fast's dependencies](README.md#fast-terminal), Weston and
`dbus-run-session`. The runner starts a private 1920 × 1080 display. No other engine,
model download or Python environment is needed for the default scenes.

```sh
bun run bench
bun run test:chromium
bun run bench:chromium --scene river --repeat 4 --out .logs/river-pairs.json
bun run bench:chromium --scene world --font-size 1.5 --angle default
bun run bench:chromium --scene gltf --param model=LittlestTokyo.glb
```

With no arguments, `bun run bench` compares the courtyard and River. Explicit options
on `bun run bench` keep the single-session commands below. Use `bench:chromium` to
customize pairs or repeat `--scene` for multiple scenes. Tokyo needs the model in
`.eval/assets/`. A scene using [runApp](examples/shared/app.ts) participates without
its own benchmark code. The River build exposes a fresh render-info object each frame
and public quality controls.

`bun run test:chromium` exercises one short courtyard pair. Run `bun test` for the
validation and regression tests without opening windows. To enforce a performance
budget, add `--max-added-ms MS`, `--max-loss PCT` or `--max-capture-ms MS` to
`bench:chromium`. The last flag limits the median of the Fast runs' p50
capture-to-terminal latencies for each scene. The command saves the report and
exits nonzero if any requested limit is exceeded.
Choose that budget from repeated measurements on the machine and scene under test.

To separate the worker's effect from the extra credit, compare these three runs
under similar load. The last command allows a third credit. Check the reported
transport, drops and capture-to-terminal latency alongside the paired results.

```sh
TT_DEPTH=2 bun run bench:chromium --scene world --param frameWorker=0
TT_DEPTH=2 bun run bench:chromium --scene world --param frameWorker=1
bun run bench:chromium --scene world --param frameWorker=1
```

### What the numbers mean

- Both sides use fresh headless Chromium profiles, the same ANGLE driver (Vulkan here),
  device pixel ratio 1 and the same scene parameters. The standalone run uses the
  normal browser animation loop, with the terminal bridge inactive. The runner removes
  Chromium's refresh limit on both sides. Fast keeps a 120 FPS ceiling and the runner
  warns if throughput comes within 5% of it. These rates describe software throughput,
  which can exceed physical display refresh.
- At font size 1 the scene is 1920 × 1064 pixels. Fast reserves 16 pixels for its status
  line and draws 960 × 266 truecolour octants, with one pixel per dot, zero tolerance
  and pacing off. Both sides use the automatic camera. The standalone River HTML is
  served intact. The observer and adapter set the same render scale, MSAA and
  tree transitions. An ordinary browser session may reduce its resolution under load.
- Each side waits for real scene draws and four seconds of warm-up, then measures
  at least twelve seconds. The second pair reverses order. Both runs advance in real
  time, so individual camera positions and simulation steps can differ. Each window
  begins and ends with a GPU drain, a one-pixel WebGL read in Chromium and an OpenGL
  finish in Fast. No per-frame wait is added. Browser draws and Fast writes count
  separately from monitor presentation.
- Each side's mean frame interval is elapsed milliseconds divided by the number
  of intervals (frames minus one). For each pair, `intervalGapMs` is the Fast interval
  minus the Chromium interval. `retentionPct` is `100 × Fast FPS / Chromium FPS`.
  FPS loss is 100 minus retention. The runner takes the median of each paired
  metric before rounding, preserving negative gaps and retention above 100%.
  Use `intervalGapRangeMs` to see the spread. The mean interval measures throughput.
  Use `ms.captureToTerminal` in the Fast report to track latency separately.
- The runner rejects a changed raster, a mismatched browser or GPU, software
  rendering, incomplete timing, scene hash mismatches and quality changes. The
  default JSON under `.logs/` includes the browser timestamps, Fast's session
  report, dropped frames and load readings. Check thermal throttling, CPU pressure
  and power state before interpreting small differences.

## Other engine comparisons

The earlier comparisons below measure rendering and encoding, terminal throughput
and picture quality separately. Rasterminal led on the simple knot and small Tokyo.
Large Tokyo was close enough for the lead to change across sessions. Older reports
use Cellshade's previous name, `three-terminal`.

### Truecolor half-blocks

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

### Scaling at size 1

The shared GPU fitter skips split patterns when their minimum edge penalty rules
them out. The native encoder and Fast ANSI parser divide large independent updates
across at most three threads. No scene changes or new settings are required.

The [per-run results](benchmarks/octant-scaling.json) compare `3b76bc6` with these changes
on the i7-1185G7 and Iris Xe laptop on battery. Each live run used a private 1920×1080
Weston GL display, Fast at font size 1, 960×266 truecolour cells, 1920×1064 scene
pixels, zero tolerance and pacing off. The cap was 120 FPS to expose differences
above 60. Rates count completed writes. The latency column measures capture through
the end of the terminal write.

| Scene | Pairs | Mean emitted FPS, before → after | Mean of median latencies, ms |
|---|---:|---:|---:|
| Courtyard | 2 | 71.23 → 77.01 | 25.37 → 22.97 |
| Littlest Tokyo | 2 | 59.24 → 58.35 | 29.83 → 29.37 |
| River at hour 17.8 | 1 | 20.12 → 21.72 | 99.00 → 87.99 |

All 4,079 received frames were emitted. The two-pair tests reversed build order.
Tokyo's result changed direction between pairs. River has only one pair. The
eight-second runs are sensitive to system load, startup and the camera path.

In a separate check, the two GPU fitters produced identical cell bytes on 130
courtyard, 128 Tokyo, 128 River, 41 fine-grid calibration and 80 synthetic frames.
In frames 61–120, the glyph search averaged 1.35 → 0.98 ms in the courtyard,
1.20 → 0.75 ms in Tokyo and 1.16 → 1.13 ms in River. River's own draw took
40.91 ms per frame, limiting the benefit of faster terminal processing.

Two replays of the 14 recordings above matched the original ANSI bytes and parsed
screens on all 1,082 frames. Median encoding and parsing time fell 36–41% on
size-1 River in motion and 43–47% on the 1219×315 courtyard turn. Changes on
the smaller 640×177 model clips were within 0.04 ms. These CPU timings exclude
the first two frames of each clip, browser transport, verification and window drawing.

```bash
scripts/bench-headless.sh bun src/cli.ts bench --angle vulkan --term fast --scene world --backend octant --font-size 1 --fps 120 --seconds 8 --stats .logs/size-1.json
```

### Tiled sharpening and direct capture

In a second comparison, the shared octant fitter sharpens eight dots together
inside the glyph shader. At 1920 × 1064 this saves a full-resolution draw and
a 16.34 MB RGBA16F texture. The other pass still does the original Oklab
conversion once per pixel. The active grid, sharpening, chroma weights, glyph
search, contrast and history are unchanged.

| Scene | Scene draw | Separate sharpening + fit | Tiled fit | Mean live FPS, separate → tiled |
|---|---:|---:|---:|---:|
| Courtyard | 4.95 ms | 2.07 ms | 1.34 ms | 63.27 → 68.00 |
| Littlest Tokyo | 9.11 ms | 1.88 ms | 0.87 ms | 54.69 → 55.79 |
| River | 37.61 ms | 2.34 ms | 1.45 ms | 21.66 → 21.86 |
| Rotating knot | 1.19 ms | 2.10 ms | 1.03 ms | — |

[Raw comparisons](benchmarks/octant-tiles.json) use the laptop on AC power. Both
fitters received the same frame in alternating order. GPU times average frames
61–120. Separate live tests used normal Chromium scheduling and two 10-second
pairs per scene on Fast at size 1, with a 120 FPS cap. All 5,206 received frames
were emitted. The River difference is small relative to run-to-run variation.

Byte comparisons covered 1,425 frames on Vulkan, OpenGL and SwiftShader, including
240 randomized full-size frames with varying simplicity and hysteresis. Every fitted
cell matched. Software rendering kept the separate passes after the tiled shader ran
slower on SwiftShader. Other GPUs and shader compilers can round differently. Use
`--param fused=0` for the reference path and `--param gpuprof=1` for pass timings.

The [direct capture option](docs/rendering.md#reusing-a-final-render-target)
also skips an 8.17 MB GPU-local copy for apps that already have a final RGBA8
texture. At size 1 both paths still read back 2,042,880 bytes of fitted cells
before WebSocket compression. A Three.js OutputPass fixture matched the host's
cell hashes across 313 frames, including switches between canvas and texture.
Forcing new multisample targets into canvas scenes cost more time than the copy
in tests, so ordinary canvas scenes keep their existing output.

To check the two filters locally, compare the fitted cells from fixed-step runs.
This example writes about 100 MB to a fresh directory.

```bash
pair=$(mktemp -d)
args=(--scene world --angle vulkan --backend octant --sink --grid 960x266 --sampling dots --sample-px 1 --frames 24)
TT_DUMP="$pair/reference" bun src/cli.ts bench "${args[@]}" --param fused=0
TT_DUMP="$pair/tiled" bun src/cli.ts bench "${args[@]}"
diff -qr "$pair/reference" "$pair/tiled"
```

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

For changes expected to preserve the entire ANSI stream, `--exact-ansi` also
compares the emitted bytes and parsed screens with a baseline on every frame.
`--timings` alternates which build goes first and reports median Fast encode,
parse and combined wall times in the JSON output. For the size-1 comparison use

```bash
base=$(mktemp -d .cache/stream-base-XXXXXX)
git archive 3b76bc6 src | tar -x -C "$base"
bun run bench:streams --baseline "$base" --timings --exact-ansi --out .logs/scaling.json "$clip"
```

## Live River octants

The [bundled game](examples/river/index.html) matches the `htmlSha256` in the
[reference runs](benchmarks/river-octants.json). If you supply a different build with
`--html PATH`, compare `workload.htmlSha256` before comparing results. Also check
`workload.params.treeLod`. Both sides now use `blend` for the bundled game. Use
`--param treeLod=original` to reproduce the tree transitions in older runs that
omitted this parameter.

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
