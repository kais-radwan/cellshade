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
   framebuffer in Oklab. It scores the 128 distinct two-colour partitions of a 2 × 4 mask.
   Inverting a mask and exchanging colours gives the same picture. A small preference
   for the previous glyph reduces flicker on near ties.
3. The [bridge](../src/sdk/bridge.ts) uses pixel buffer objects and fences to read back the
   fitted grid asynchronously. Each cell occupies eight bytes before compression, including
   its glyph index and two RGB values.
4. The [decoder](../src/frameDecoder.ts) reconstructs every message in order. If a live
   terminal falls behind, [the session](../src/session.ts) keeps the newest pending frame.
   The encoder compares it with the last picture actually written. A resize or backend
   switch starts a new grid and a full repaint.
5. The [octant encoder](../src/backends/octant.ts) skips unchanged cells and reuses the
   foreground and background wherever possible. It can choose an equivalent inverted glyph
   to save a colour change. One writer delivers the ANSI update in order.

### Sampling and quality

`--sampling auto` chooses `dots` for reported cell widths below eight pixels. It uses a 2 × 4
sample grid. The `fine` path uses a 4 × 8 sample grid and also considers extra geometric glyphs.
`--sample-px N` controls how many rendered pixels contribute along each sample edge. In automatic
mode, the dots path limits extra supersampling to a two-megapixel budget.

At `--tolerance 0 --pace off`, truecolour octant updates preserve every visible fitted RGB value.
On a constrained connection, `--pace auto --tolerance 2` permits colour error and can lower the
frame cap, switch to 256 colours or shrink the grid. Those changes affect the picture.

### Transfer and backpressure

The host grants capture credits to bound work in flight. Live truecolour octants normally have
two slots, with one slot for fixed-step recordings. In a live River session with Fast, a browser
worker can send a completed frame while both GPU readback buffers are occupied. Compare with
`--param frameWorker=0` and check `transport.frameWorker` in the report.

For fitted grids of at least 64 KiB, a [WebAssembly SIMD packer](../src/sdk/pack.c) can skip
unchanged cells and represent small RGB changes with two or three bytes. It keeps a changed-pair
mask if that is as small or smaller. Small grids, incompressible frames and browsers without SIMD
use full messages. On the worker path, an unprofitable delta triggers eight direct transfers
into reusable buffers before the browser tries again with a new full frame.

This compression applies to the local WebSocket. Use `TT_DELTA=pairs` for the previous mask
format or `TT_DELTA=0` for full messages. The report separates `transport.bytesPerFrame`
(browser messages, mean) from `bytesPerFrame` (terminal writes, percentiles). See
[replaying a recording](../BENCHMARKS.md#replaying-a-recording) for an exact comparison.

### Fast window

The [C parser](../src/fast/ansi.c) updates a bounded character grid. The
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
