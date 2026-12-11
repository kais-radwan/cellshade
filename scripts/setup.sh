#!/usr/bin/env bash
# Reproducible setup: pinned Aniterm commit, Python env (CUDA torch on NVIDIA hosts, CPU torch otherwise),
# native encoder build (CUDA kernels too when nvcc is present), and the Bun workspace.
set -euo pipefail
cd "$(dirname "$0")/.."
COMMIT=$(cat upstream/ANITERM_COMMIT)
if [ ! -d upstream/aniterm/.git ]; then
  git clone https://github.com/cheese-cakee/aniterm.git upstream/aniterm
fi
git -C upstream/aniterm fetch -q origin "$COMMIT" 2>/dev/null || true
git -C upstream/aniterm checkout -q "$COMMIT"
[ -x .venv/bin/python ] || uv venv .venv --python 3.13
uv pip install --python .venv/bin/python --torch-backend=auto -e upstream/aniterm pillow
make -C upstream/aniterm all
bun install
echo "ok — try: bun src/cli.ts doctor && bun src/cli.ts demo"
