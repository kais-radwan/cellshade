# Cellshade

<a href="docs/river-comparison.mp4?raw=1">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/river-still.webp">
    <img src="docs/river-comparison.webp" alt="River at sunset in Fast. Cellshade octants on the left and Rasterminal Unicode half-blocks on the right, with matching 8× views of the boat’s lantern below. Download the 4K video.">
  </picture>
</a>

[Download the 4K MP4 (12 s, 28 MB)](docs/river-comparison.mp4?raw=1) · [Try the comparison](docs/rendering.md#comparing-river-renderers) · [Chromium vs Fast](BENCHMARKS.md#chromium-vs-fast)

*Watch the pole sweep past the lantern. Both sides replay the same six seconds of [River](#river)
in the Fast terminal, first at font size **1**, then **1.5**. Each pair uses the same grid and
fixed time steps.*

**Real-time Three.js in your terminal.** Cellshade draws each frame with Unicode characters
and ANSI colours. Walk through a scene, orbit a model or switch renderers while it runs.
Every terminal mode is text-only, with no Sixel, Kitty graphics or image extensions.

## Quick start

On Linux, install [Bun](https://bun.sh/) and make sure `chromium` is on your `PATH` with WebGL 2
available. A C compiler enables the native encoder. The regular terminal also has a TypeScript fallback.

```sh
git clone https://github.com/kais-radwan/cellshade.git
cd cellshade
bun install --frozen-lockfile
bun run river
```

River builds the terrain and compiles shaders at startup. On a busy machine this can take
over a minute. The boat starts moving automatically. Press `q` to quit.
See [River](#river) for the sunset settings from the video.

### Courtyard

Run `bun run demo` for a lighter scene. Hold `w` to walk towards the fountain. Watch the edge
of the spinning knot while you press `b` to switch between octants and half-blocks.

| Courtyard controls | Action |
|---|---|
| `w` `a` `s` `d` · `Shift` | Move · run |
| Mouse drag or arrow keys | Look around |
| `b` · `p` | Switch renderer · pause |
| `i` · `r` | Toggle status line · repaint |
| `q` or `Esc` | Quit and print timings |

Use `bun run cellshade --help` for all commands and `bun run doctor` to check your terminal
and GPU. If Chromium reports software rendering, try `bun run demo --angle vulkan`. For
missing glyphs, try `bun run demo --glyphs quadrant` or see
[terminal compatibility](docs/rendering.md#terminal-compatibility).

## Fast terminal

The optional **Fast** window can draw a character in as little as 2 × 4 pixels. It parses
Cellshade's UTF-8 and ANSI in-process, then draws the grid with OpenGL and a built-in octant
font. It accepts only the terminal commands Cellshade emits.

```sh
pkg-config --cflags --libs sdl2 gl freetype2
bun run demo --term fast --font-size 1.5
```

Fast needs a graphical session, a C compiler, `pkg-config`, SDL2, OpenGL 3.3 and FreeType development
files, plus `fc-match` and a monospace font. Use `--windowed` to start smaller, `F11` for fullscreen
and `+` or `-` to change the cell size.

| Font size | Pixels per cell | Cells at 1920 × 1080 | Scene resolution |
|---:|---:|---:|---:|
| `1` | 2 × 4 | 960 × 266 | 1920 × 1064 |
| `1.5` | 3 × 6 | 640 × 177 | 1280 × 708 |
| `2` | 4 × 8 | 480 × 133 | 960 × 532 |

Smaller cells show more detail and take more work per frame. Fast rounds the cell width to
the nearest pixel, so sizes `1` and `1.2` give the same grid. Check the status line for the actual size.

## Scenes

| Scene | How to run it |
|---|---|
| [River](#river) | `bun run river` to take the boat downriver |
| [Courtyard at dusk](docs/courtyard.png) | `bun run demo` to walk around, or `bun run demo --autopilot` for a camera tour |
| Calibration card | `bun run demo --scene calibration` to check colour, orientation and aspect ratio |
| glTF viewer | Put a model in `.eval/assets/` and run `bun run demo --scene gltf --param model=your-model.glb` |
| Browser view | `bun run cellshade serve` prints a local URL for the courtyard in a normal browser tab |

In the glTF viewer, drag or press `a` / `d` to orbit and `w` / `s` to zoom. Add `--autopilot`
for automatic rotation. Models such as [Littlest Tokyo](https://github.com/mrdoob/three.js/blob/dev/examples/models/gltf/LittlestTokyo.glb)
are separate downloads.

### River

`bun run river` is shorthand for `bun run demo --scene river`. The [game](examples/river/index.html)
includes its textures and Three.js in one HTML file. No separate build or asset download is needed.
To match the first half of the video, use the [Fast terminal](#fast-terminal) at sunset.

```sh
bun run river --term fast --angle vulkan --font-size 1 --param hour=17.8
```

The [full-resolution sunset screenshot](docs/river.png) shows 255,360 characters (960 × 266 cells).
To switch between Cellshade and Rasterminal with `b`, follow the [comparison setup](docs/rendering.md#comparing-river-renderers).

Use WASD or the arrow keys to steer, drag to look around and scroll to zoom. Press `i` to
hide the status line. For a lighter workload, try `--font-size 1.5` or `--font-size 2` in Fast.

The [River adapter](examples/river/main.ts) blends the bundled game's tree models as you
move, so branches change gradually with distance. Add `--param treeLod=original` to
compare the game's abrupt transitions. Other builds supplied with `--html PATH` keep
their own tree rendering by default.
For your own Three.js scene, see [adding a scene](docs/rendering.md#adding-a-scene).

## How the picture becomes text

An octant character divides one cell into **two columns and four rows**. Each of the eight positions
uses either the foreground or the background colour. A half-block such as `▀` gives you two positions.
At the same grid size, octants give you four times as many.

1. Three.js renders the scene in headless Chromium. A shader picks a glyph and two colours for
   each cell by comparing patterns in Oklab colour space.
2. The browser reads back the fitted cells asynchronously. It can send just the changes over a
   local WebSocket to Bun.
3. Bun skips unchanged cells, reuses colours and writes the update as UTF-8 and ANSI. Keyboard
   and mouse events travel back to the scene.

The two-colour fit approximates the original pixels. With truecolour octants and the defaults
(`--tolerance 0 --pace off`), **compression preserves every fitted dot and its RGB value**
in each emitted frame. The terminal's font still determines how the glyphs look.

## Benchmarks

How much does turning a game into terminal text cost? `bun run bench` runs the courtyard
and River in standalone Chromium, then through the full Cellshade pipeline into Fast.
It repeats each pair in reverse order on a private 1920 × 1080 Weston display.

```sh
bun run bench
bun run test:chromium
bun run bench:chromium --scene river --repeat 4 --out .logs/river-pairs.json
```

These commands need the [Fast dependencies](#fast-terminal), Weston and `dbus-run-session`.
The short test checks one courtyard pair. The full comparison measures live throughput
after warm-up, at matching 1920 × 1064 scene resolution and font size 1.

| Scene | Added ms/frame | Chromium FPS retained | Chromium ms/frame | Fast ms/frame |
|---|---:|---:|---:|---:|
| River at sunset | 5.09 | 88.9% | 40.91 | 46.00 |
| Littlest Tokyo | 4.66 | 67.7% | 9.77 | 14.43 |
| Courtyard | 5.81 | 48.5% | 5.49 | 11.30 |

These medians come from two passes per scene on an Iris Xe laptop on AC power
using the default transfer worker and three credits. A few milliseconds
cost a larger share of the frame budget in a fast scene. The gap includes capture,
conversion, transport and terminal output. See [Chromium vs Fast](BENCHMARKS.md#chromium-vs-fast)
for settings, variation and what the counters measure. Tokyo uses a separately downloaded model.

With explicit options, `bun run bench` still measures one Cellshade session.

```sh
bun run bench --grid 160x45 --frames 180 --sink --stats .logs/world.json
bun run bench --term fast --font-size 1.5 --seconds 30 --stats .logs/fast.json
```

The first command advances the courtyard by 1/60 second per frame and discards the encoded output.
The second runs live with the Fast window. `emittedFps` counts completed writes. Display refresh
and physical presentation can differ.

Across [14 saved recordings](BENCHMARKS.md#lossless-octant-streams), Cellshade reproduced
**181,040,076 fitted cells** exactly. Compared with `c81b59a`, total bytes fell **57%** between
Chromium and Bun, **25.7%** in Fast's ANSI output and **1.2%** in regular ANSI output.
Those figures measure stream size. See [scaling at font size 1](BENCHMARKS.md#scaling-at-size-1)
for frame rates, latency and exact-output checks in the courtyard, Tokyo and River.

[Rendering guide](docs/rendering.md) · [Benchmarks and methodology](BENCHMARKS.md) ·
[Third-party notices](THIRD_PARTY_NOTICES)
