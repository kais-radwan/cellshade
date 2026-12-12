# Rendering with Cellshade

[Quick start](../README.md#quick-start) · [Adding a scene](#adding-a-scene) ·
[Renderers](#renderers) · [Frame pipeline](#frame-pipeline) · [Benchmarks](../BENCHMARKS.md)

![The courtyard demo in Fast, with the octant renderer and live status line visible](courtyard.png)

*The courtyard at font size 2. Walk towards the fountain and look up to see the sculpture.*

## Terminal compatibility

Run `bun run doctor` in the terminal you want to use. In an interactive session it prints
colour swatches, sample glyphs and a test picture. The JSON report also lists the WebGL
renderer Chromium found with its default settings and with Vulkan. The Python and NVIDIA
checks concern optional backends. Neither is required to run the courtyard.

Without window flags, Cellshade draws in the current terminal. To launch a fresh window,
pass `--term` with `ghostty`, `kitty`, `foot`, `alacritty`, `wezterm`, `xfce4-terminal` or `xterm`.
The launcher applies settings to that window only. The separate [Fast terminal](../README.md#fast-terminal)
has its own glyphs and a parser for the sequences Cellshade emits.

```sh
bun run demo --term ghostty --font-size 1 --colors truecolor
bun run demo --term kitty --windowed
bun run demo --term fast --font-size 1.5 --angle vulkan
```

Font sizes across emulators can produce very different grids. Compare the cell dimensions,
grid and capture resolution in the exit summary. The last row in Fast is at least 16 pixels tall.

### Choosing characters and colours

[Detection](../src/caps.ts) uses terminal replies, the environment, terminfo and known emulator
capabilities. Through tmux it also queries the client. It chooses colours and glyphs independently.
A font with missing symbols can still produce blank squares even if the probe succeeds.

| Symptom | First thing to try |
|---|---|
| Squares or gaps in the image | `--glyphs quadrant`, then `--glyphs halfblock` or `--glyphs ascii` |
| Unexpected monochrome output | Check `NO_COLOR` and the terminal report. Use `--colors truecolor` if supported. |
| Only ASCII appears | Check that the terminal and the shell use a UTF-8 locale. |
| Poor performance during motion | Try `--max-cols 160` or a larger font. Compare `ms.write` with `ms.readback` in a benchmark. |
| Software rendering in Chromium | Try `--angle vulkan` or `--angle gl`, then check `gl` in the benchmark report. |
| Distorted shapes | Run `bun run demo --scene calibration`. The circle should be round. If the terminal omits cell dimensions, Cellshade assumes 1:2. |

`--glyphs` accepts `auto`, `octant`, `legacy13`, `quadrant`, `halfblock` and `ascii`.
`legacy13` includes wedges, stripes and thirds from Unicode 13. On the full tier, the
[octant table](../src/backends/octant-table.ts) covers all 256 possible 2 × 4 masks.
The GPU restricts the glyph search to the selected tier.

`--colors` accepts `auto`, `truecolor`, `256`, `16`, `8` and `mono`. Cellshade maps
colours in Oklab and uses the terminal's palette when available. `--dither on` and
`--dither off` override the default dithering policy.

## Adding a scene

Create `examples/spin/main.ts` with the code below. The [shared example shell](../examples/shared/app.ts)
owns the render loop, resize handling and input. Your scene supplies a camera and an update function.
Time is in seconds.

```ts
import * as THREE from "three";
import { runApp } from "../shared/app";

runApp(() => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50);
  camera.position.z = 4;

  const cube = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshNormalMaterial());
  scene.add(cube);

  return {
    scene,
    camera,
    update(_dt, t) {
      cube.rotation.set(t * 0.6, t, 0);
    },
  };
});
```

```sh
bun run demo --scene spin
bun run cellshade serve --scene spin
```

The second command prints a browser URL. The same scene runs with normal DOM input when the
terminal bridge is inactive. For asynchronous assets, return a `ready()` function that becomes
true once loading finishes. Fixed-step captures wait for it. The [glTF viewer](../examples/gltf/main.ts)
shows how to load models and read repeated `--param key=value` options from the page URL.

If your app already owns its render loop, use [`createTerminalBridge`](../src/sdk/bridge.ts).
Apply `width`, `height` and `displayAspect` in `onConfig`, handle `onInput`, then call
`capture()` immediately after your final draw. Check `canCapture()` before expensive work.
The [River adapter](../examples/river/main.ts) is an example for a game with its own camera
and post-processing. River demos, benchmarks and captures use the bundled
[`examples/river/index.html`](../examples/river/index.html). Use `--html PATH` to override
it with another single-file build that exposes the same `3d-scene` interface.

### Reusing a final render target

If your last pass already writes display-ready bytes into a texture, the octant fitter
can sample it directly. Provide the current target on each capture, including when a
post-processing chain alternates between two targets.

```ts
const bridge = await createTerminalBridge({
  renderer,
  onConfig: ({ width, height, displayAspect }) => {
    resizePipeline(width, height, displayAspect);
  },
  captureTarget: () => finalTarget,
});
```

The target must be a resolved 2D RGBA8 texture at the configured size. Use
`THREE.UnsignedByteType`, `THREE.RGBAFormat` and `THREE.NoColorSpace`. The last pass
must already have applied tone mapping and sRGB output encoding. Rendering a scene
into a normal Three.js target can leave linear colours there. An sRGB texture with
hardware decoding would also feed the wrong values to the fitter. Use a single-sample
target if switching to a raw RGBA backend.

Your application owns the target and can reuse it after `capture()` returns. Return
`null` or omit `captureTarget` when drawing to the canvas. Creating an extra target
solely for capture can cost more than the canvas copy, especially with MSAA.

## Renderers

The default list is `octant,half-block`. Press `b` to cycle through the selected list. With one
backend selected there is nothing to switch to.

| Backend | Work performed | Setup |
|---|---|---|
| `octant` | GPU glyph fitting and two colours per cell, followed by host-side ANSI encoding | Included |
| `half-block` | CPU conversion to upper and lower colours using `▀` | Included |
| `glyph-fit` | Aniterm's deterministic Oklab solver | Python worker |
| `aniterm` | Aniterm GlyphNet v3.2 | Python worker and model weights |
| `rasterminal` | Rasterminal's truecolour Unicode half-block encoder | Optional comparison build |

The first two use a native C encoder when available. It builds into `.cache/` on first use
and detects AVX2 at runtime. Set `TT_NATIVE=0` to exercise the TypeScript fallback.
Fast still needs a C compiler for its own parser and window.

### Python workers

With Git, `uv`, Make and a C compiler installed, run the following from the project root.
[Setup](../scripts/setup.sh) checks out the pinned Aniterm revision under `upstream/`,
creates `.venv/` with Python 3.13, installs PyTorch and builds the upstream extensions.
The neural backend downloads weights on first use.

```sh
scripts/setup.sh
bun run demo --backend octant,half-block,glyph-fit,aniterm
bun run bench --backend aniterm --grid 80x22 --sink
```

Worker glyph tiers are `blocks`, `sextants`, `octants` and `full`. Fast supports up to
`octants`. Set `--threads N` to change the PyTorch CPU thread count.

### Comparing River renderers

To try the [README comparison](../README.md#cellshade), set up the
[Fast terminal](../README.md#fast-terminal) and build the Rasterminal adapter once.
The build needs `curl`, `tar`, a C compiler and a C++17 compiler.

```sh
scripts/setup-bench.sh blocks
```

Run either command below. Press `b` to switch renderers in the same game, `i` to hide the
status line and `q` to quit and see separate timings.

```sh
bun run river --term fast --angle vulkan --font-size 1 --param hour=17.8 --backend octant,rasterminal
bun run river --term fast --angle vulkan --font-size 1.5 --param hour=17.8 --backend octant,rasterminal
```

In the video, River runs in Chromium on both sides. Fast draws Cellshade's ANSI octants on
the left and [Rasterminal's truecolour Unicode half-blocks](../BENCHMARKS.md#river-encoder-comparison)
on the right. Both use the same terminal grid. Octants sample 2 × 4 positions per cell and
half-blocks sample 1 × 2, so the game renders at different resolutions.

| Font size | Cells in Fast at 1920 × 1080 | Cellshade input | Rasterminal input |
|---:|---:|---:|---:|
| 1 | 960 × 266 | 1920 × 1064 | 960 × 532 |
| 1.5 | 640 × 177 | 1280 × 708 | 640 × 354 |

Each take uses the first 360 simulation steps from `bench --frames` at 1/60 second per step.
The MP4 shows every second frame and the README loop shows every third frame. The top row
shows Fast's output after ANSI decoding, with the status line cropped out. The lower row
enlarges the same 240 × 90 pixel area on each side by 8× using nearest-neighbour scaling.
For wall-clock timings, see the [live River benchmarks](../BENCHMARKS.md#live-river-octants).

This command uses half-blocks on both sides. At 480 × 133 cells, both encoders receive
480 × 266 pixels.

```sh
bun run river --term fast --angle vulkan --font-size 2 --backend rasterminal,half-block --ss 1
```

The status line is amber for Rasterminal, violet for Cellshade octants and teal for
Cellshade half-blocks. For identical source frames, use the
[recorded encoder comparison](../BENCHMARKS.md#river-encoder-comparison).

## Frame pipeline

1. The [host](../src/host.ts) bundles a scene, serves it on loopback and launches Chromium
   with a temporary profile. Each session has its own WebSocket token.
2. After the scene's final draw, the [GPU fitter](../src/sdk/octant.ts) samples the
   final texture or a copy of the canvas in Oklab. There are 128 distinct two-colour partitions of a 2 × 4 mask.
   Inverting a mask and exchanging colours gives the same picture. Every non-flat mask
   has at least two internal edges. When the flat fit costs less than one edge, the
   fitter can skip the other partitions, leaving a margin for floating-point rounding.
   Small penalties relative to the sample energy, including zero, keep the full search.
   The extra glyphs and preference for the previous glyph still apply.
3. The [bridge](../src/sdk/bridge.ts) uses pixel buffer objects and fences to read back the
   fitted grid asynchronously. Each cell occupies eight bytes before compression, including
   its glyph index and two RGB values.
4. The [decoder](../src/frameDecoder.ts) reconstructs every message in order. If a live
   terminal falls behind, [the session](../src/session.ts) keeps the newest pending frame.
   The encoder compares it with the last picture actually written. A resize or backend
   switch starts a new grid and a full repaint.
5. The [octant encoder](../src/backends/octant.ts) skips unchanged cells and reuses the
   foreground and background wherever possible. It can choose an equivalent inverted glyph
   to save a colour change. At zero tolerance, the native encoder can split a large
   update between consecutive changed glyphs with disjoint colour pairs. Both pens
   must change there, so each slice can generate exactly the same text independently.
   One writer delivers the ANSI update in order.

### Sampling and quality

`--sampling auto` chooses `dots` for reported cell widths below eight pixels. It uses a 2 × 4
sample grid. The `fine` path uses a 4 × 8 sample grid and also considers extra geometric glyphs.
`--sample-px N` controls how many rendered pixels contribute along each sample edge. In automatic
mode, the dots path limits extra supersampling to a two-megapixel budget.

At one pixel per dot, the default filter sharpens all eight samples of a cell in the
glyph shader. A 4 × 6 tile includes the one-pixel border required for the same 3 × 3
filter at each sample. The shader uses two values in the first pass's unused alpha
channel to reproduce half-float rounding without a second full-size texture. Fine
sampling, larger source blocks, custom sharpening or chroma weights and detected
software renderers keep separate draws. Compare against those draws with
`--param fused=0`. The older `--param fused=1`
experiment keeps both intermediates at full precision and can change glyphs.

At `--tolerance 0 --pace off`, truecolour octant updates preserve every visible fitted RGB value.
On a constrained connection, `--pace auto --tolerance 2` permits colour error and can lower the
frame cap, switch to 256 colours or shrink the grid. Those changes affect the picture.

### Measuring GPU time

Use `--param gpuprof=1` and check `.logs/page.log` for 60-frame averages on drivers
with GPU timer queries. The shared scene runner measures the scene draw as `game`.
Apps with their own loop can wrap their draw in `bridge.profileRender(draw)` when
available. With a supplied texture the `copy` entry disappears. With tiled fitting,
`fit(tiled)` includes sharpening. Compare that time with `sharpen` plus `fit` on the
reference path. Fence age also includes queued GPU work and polling, so adding it
to the render times would count that work twice. For apps using `profileRender`,
the profiler also times the gap from observing the last outstanding fence complete
to starting the next draw. Overlapping draws count as zero. This gap includes
readback, CPU work and waiting for credits. Other GPU work can run during it.

### Transfer and backpressure

The host grants capture credits to bound work in flight. Live Fast sessions with
`onCaptureReady` request a browser worker for every scene. For truecolour octants,
the worker can send one completed frame while both GPU readback buffers are occupied.
By default the page performs WebAssembly packing. The direct socket uses at most two
credits and fixed-step recordings use one. If the worker cannot start, the page
falls back to the direct socket.

Compare `--param frameWorker=0` with `--param frameWorker=1` and check
`transport.frameWorker` in the report. The Chromium benchmark rejects a fallback
when explicitly asked for the worker. Compare added milliseconds per frame and
capture-to-terminal latency together, since the extra credit can increase latency.

For fitted grids of at least 64 KiB, a [WebAssembly SIMD packer](../src/sdk/pack.c) can skip
unchanged cells and represent small RGB changes with two or three bytes. It keeps a changed-pair
mask if that is as small or smaller. Small grids, incompressible frames and browsers without SIMD
use full messages. On the worker path, an unprofitable delta triggers eight direct transfers
into reusable buffers before the browser tries again with a new full frame.

This compression applies to the local WebSocket. Use `TT_DELTA=pairs` for the previous mask
format or `TT_DELTA=0` for full messages. The report separates `transport.bytesPerFrame`
(browser messages, mean) from `bytesPerFrame` (terminal writes, percentiles). See
[replaying a recording](../BENCHMARKS.md#replaying-a-recording) for an exact comparison.

#### Transfer experiments

Use these independent flags on live Fast octants. The defaults keep page packing,
full readback and immediate use of each of the three credits.

- `--param workerPack=1` lets the page read the PBO directly into a reusable
  transferable buffer. The worker copies the raw cells into alternating WASM
  buffers, packs them and calls `WebSocket.send` on the resulting view. It
  returns the original buffer to the page once the socket has copied the data.
  On dense cooldown it sends the lease directly. A config change resets the
  worker's delta base in frame order. The default path instead reads directly
  into WASM and copies the smaller packed message for transfer to the worker.
- `--param adaptiveCredits=1` delays spending the next credit when an older
  readback was still outstanding at capture. The delay tracks how long the
  last two readbacks overlapped, with a target capped at one third of the
  observed interval. The fence poll releases the credit early if the queue
  drains. The limit stays at two PBOs and three host credits. This applies to
  live Fast truecolour octants with a worker and no `TT_DEPTH` override.
- `--param gpuDiff=1` compares the current and previous fitted RGBA8 targets
  on the GPU. Each mask pixel covers 8 × 8 cells. The page reads the mask and
  a predicted rectangle around recent changes into the same PBO. If any
  changed tile falls outside it, the slot retains its fitted texture for a
  second asynchronous read of the entire frame. A stationary image needs
  only the mask after warm-up. Widely scattered changes can require a full
  read plus the mask on every frame. This option works with either packer.
- `--param gpuDiff=auto` uses the same exact comparison and full retry. It
  can split motion into two rectangles across a gap of at least five empty
  tile rows or columns if the padded areas together save more than 25%
  over one rectangle. Each slot keeps its own prediction. For a partial
  read, one `getBufferSubData` call fetches the mask and both rectangles.
  If predicted coverage reaches 75% of the grid or three consecutive
  checks miss, the next 32 captures skip the comparison and read in full.
  A full read with a mask then tests whether localized motion has returned.
  The first capture after configuration always reads in full without a mask.

Check `transport.workerPack`, `transport.adaptiveCredits`, `transport.gpuDiffFrames`
and `transport.deltaFrames` in the session report. `gpuDiffFrames` counts
frames that actually used a mask, including full probes and retries.
`transport.gpuBytesPerFrame`
counts requested pixel bytes including masks and retries, averaged over received
frames including warm-up. Driver overhead and internal GPU copies are outside
this count. At size 1 a full read costs 2,042,880 bytes before the 48-byte header.
See the [measurements](../BENCHMARKS.md#transfer-experiments) for latency and FPS.

### Fast window

The [C parser](../src/fast/ansi.c) updates a bounded character grid. Large writes
can use up to three threads when the text positions the cursor and sets both pens
at independent row boundaries. Small writes and dependent rows use the serial parser. The
[OpenGL shader](../src/fast/window.c) draws the grid in one call. At sizes 1 and 2 it reads
the eight mask bits directly from each octant glyph index. Other sizes and characters use
a font atlas. Fast has no shell, general-purpose terminal emulation or pixel input path.

## Development checks

The `cellshade` and legacy `three-terminal` executables both point to
[`src/cli.ts`](../src/cli.ts). From a checkout, `bun run cellshade demo`, `bun run demo`
and `bun src/cli.ts demo` all launch the same code.

```sh
bun test
TT_NATIVE=0 bun test
bunx --no-install tsc --noEmit
```

The Rasterminal integration test runs when its optional library has been built. The tests
use the same ANSI parser as Fast to check the resulting glyphs and visible colours. For
interactive or browser failures, check `.logs/chromium.log`, `.logs/page.log` and the
relevant worker log. Run `bun run cellshade --help` to list all CLI flags.
