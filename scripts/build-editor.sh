#!/bin/sh
# Builds the editor (VectorCraft 0.24.1, MIT or Apache-2.0) from source with no Discord, ArtCraft or website links
# (patches/editor-no-community.patch), into vc-patch/, which the server prefers over the downloaded editor in vc/.
# Needs: git, rust (rustup), about 15 GB of free disk for a few minutes. Run from the repo root:   sh scripts/build-editor.sh
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${EDITOR_BUILD_DIR:-$HOME/pga-editor-build}"
VER="${1:-0.24.1}"
mkdir -p "$WORK"
[ -d "$WORK/src" ] || git clone --depth 1 --branch "v$VER" https://github.com/storytold/vectorcraft "$WORK/src"
cd "$WORK/src"
git apply --check "$ROOT/patches/editor-no-community.patch" 2>/dev/null && git apply "$ROOT/patches/editor-no-community.patch" || echo "patch already applied (or does not apply): continuing"
rustup target add wasm32-unknown-unknown
command -v wasm-bindgen >/dev/null || cargo install wasm-bindgen-cli --version "$(grep -A1 'name = "wasm-bindgen"$' Cargo.lock | grep version | cut -d'"' -f2)" --locked
CARGO_INCREMENTAL=0 CARGO_TARGET_DIR="$WORK/target" cargo build --release --target wasm32-unknown-unknown -p vectorcraft-web --bin vectorcraft-web
OUT="$ROOT/vc-patch"; mkdir -p "$OUT"
wasm-bindgen --target web --weak-refs --no-typescript --out-dir "$WORK/out" --out-name vectorcraft-web "$WORK/target/wasm32-unknown-unknown/release/vectorcraft-web.wasm"
# the server serves these under the downloaded editor's file names (see app/brand.js)
NAME="$(ls "$ROOT/vc" | grep -E '^vectorcraft-web-[0-9a-f]+\.js$' | head -1 | sed 's/\.js$//')"
cp "$WORK/out/vectorcraft-web.js" "$OUT/$NAME.js"; cp "$WORK/out/vectorcraft-web_bg.wasm" "$OUT/${NAME}_bg.wasm"
echo "Editor built into $OUT. Restart the server. You can delete $WORK now (several GB)."
