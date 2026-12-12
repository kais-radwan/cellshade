#!/usr/bin/env bash
# Optional public benchmarks. Keep source, dependencies and build products local.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=.cache/bench
mkdir -p "$dir"
fetch() {
  local file="$dir/$1"
  if [[ ! -f "$file" ]]; then
    curl -fsSL --retry 2 "$2" -o "$file.part"
    printf '%s  %s\n' "$3" "$file.part" | sha256sum -c -
    mv "$file.part" "$file"
  fi
  printf '%s  %s\n' "$3" "$file" | sha256sum -c -
}
adapter() {
  mkdir -p "$1/examples/bench_sink"
  cp tools/bench-sink.rs "$1/examples/bench_sink/mod.rs"
  cp "tools/bench-$2.rs" "$1/examples/termbench.rs"
}
case "${1:-main}" in
  main|rasterminal|ratatui|blocks) ;;
  xre)
    rev=7f17b093162ed329fc9cf9c0d9d635a7211689d2
    fetch xre.tar.gz "https://codeload.github.com/ulpian/xRenderEngine/tar.gz/$rev" \
      b33da0b6e1273f7906d4c9b26c7334e2f531f9e275951f437149da4687425b36
    mkdir -p "$dir/xre"
    tar -xzf "$dir/xre.tar.gz" -C "$dir/xre" --strip-components=1 --exclude='*/assets/*' --exclude='*.gif'
    adapter "$dir/xre/crates/xre" xre
    CARGO_HOME="$PWD/$dir/cargo" cargo build --locked --release -p xre-rs --example termbench \
      --manifest-path "$dir/xre/Cargo.toml" -j "${JOBS:-3}"
    bun tools/bench-knot.ts
    exit ;;
  tty-3d)
    fetch tty-3d-0.1.0.tgz https://registry.npmjs.org/@three-ws/tty-3d/-/tty-3d-0.1.0.tgz \
      0d941da6a9918459d81ecd2b4e58c62054c8150f3e9e487db7ac05861bdb7d1b
    mkdir -p "$dir/tty-3d"
    tar -xzf "$dir/tty-3d-0.1.0.tgz" -C "$dir/tty-3d" --strip-components=1
    (cd "$dir/tty-3d" && npm install --ignore-scripts --no-audit --no-fund --cache ../npm-cache --omit=dev \
       --no-save @gltf-transform/core@4.5.1 @gltf-transform/extensions@4.5.1 meshoptimizer@1.3.0)
    bun tools/bench-knot.ts
    exit ;;
  *) echo 'usage: scripts/setup-bench.sh [main|rasterminal|ratatui|blocks|xre|tty-3d]' >&2; exit 2 ;;
esac
if [[ "${1:-main}" != ratatui ]]; then
  rev=dba6d470bf6dc5830ea7ce91cd8d7bc5ff76d223
  fetch rasterminal.tar.gz "https://codeload.github.com/PavolUlicny/rasterminal/tar.gz/$rev" \
    415a1bbe4d3d89b07d031890b7557bffdafb7af4cd2917095a0140b99a93f273
  if [[ "${1:-main}" == blocks ]]; then
    # Only Framebuffer and its link dependencies. No third-party source edits.
    src="$dir/blocks-src"
    mkdir -p "$src"
    tar -xzf "$dir/rasterminal.tar.gz" -C "$src" --strip-components=1 \
      "rasterminal-$rev/src" "rasterminal-$rev/vendor/miniz" "rasterminal-$rev/LICENSE"
    common=(-O3 -DNDEBUG -fPIC -march=native -DMINIZ_NO_ARCHIVE_APIS -DMINIZ_NO_STDIO -DMINIZ_NO_ZLIB_COMPATIBLE_NAMES)
    "${CC:-cc}" "${common[@]}" -c "$src/vendor/miniz/miniz.c" -o "$dir/blocks-miniz.o"
    "${CXX:-c++}" "${common[@]}" -std=c++17 -flto -funroll-loops -fno-semantic-interposition -pthread \
      -I"$src" -I"$src/vendor/miniz" -shared tools/bench-blocks.cpp \
      "$src"/src/terminal/{color,framebuffer,kitty,sixel,sixel_palette}.cpp "$dir/blocks-miniz.o" \
      -o "$dir/blocks.so.tmp"
    mv "$dir/blocks.so.tmp" "$dir/blocks.so"
    printf '%s\n' "$rev" > "$dir/blocks.rev"
    exit
  fi
  mkdir -p "$dir/rasterminal"
  tar -xzf "$dir/rasterminal.tar.gz" -C "$dir/rasterminal" --strip-components=1
  cmake -S "$dir/rasterminal" -B "$dir/build" -DCMAKE_BUILD_TYPE=Release -DRASTERMINAL_BUILD_TESTS=OFF
  cmake --build "$dir/build" -j "${JOBS:-3}"
fi
if [[ "${1:-main}" != rasterminal ]]; then
  fetch ratatui-3d.crate https://static.crates.io/crates/ratatui-3d/ratatui-3d-0.1.0.crate \
    c4606ff49d04b984b2d80eb7a96ceb80305c44191a8f01de9262a605b3e63ba3
  tar -xzf "$dir/ratatui-3d.crate" -C "$dir"
  crate="$dir/ratatui-3d-0.1.0"
  adapter "$crate" ratatui
  printf '\n[[example]]\nname = "termbench"\npath = "examples/termbench.rs"\n' >> "$crate/Cargo.toml"
  CARGO_HOME="$PWD/$dir/cargo" cargo build --locked --release --example termbench --no-default-features \
    --features gltf --manifest-path "$crate/Cargo.toml" -j "${JOBS:-3}"
  bun tools/bench-knot.ts
fi
