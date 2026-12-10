#!/bin/sh
# Downloads the VectorCraft web build (a static site) from its GitHub release into vc/, where PGA serves
# it at /vc/. VectorCraft is MIT or Apache-2.0 (github.com/storytold/vectorcraft). The folder is not part of this repo:
# run this once after cloning. Its source is at github.com/storytold/vectorcraft.
#   sh scripts/fetch-vectorcraft.sh [version]
set -e
VER="${1:-0.24.1}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/../vc"
TMP="$(mktemp -d)"
for need in curl unzip; do command -v "$need" >/dev/null || { echo "This needs '$need' installed."; exit 1; }; done
echo "Downloading the VectorCraft $VER editor..."
curl -fL --retry 3 -o "$TMP/vectorcraft-web-$VER.zip" "https://github.com/storytold/vectorcraft/releases/download/v$VER/vectorcraft-web-$VER.zip"
unzip -q "$TMP/vectorcraft-web-$VER.zip" -d "$TMP/x"
rm -rf "$OUT" && mkdir -p "$OUT"
cp -R "$TMP/x/vectorcraft-web-$VER/." "$OUT/"
# the same editor rebuilt without its Discord, ArtCraft and website links, from PGA's own release; it goes in vc-patch/
PATCHED="https://github.com/mraudioofficial/PGA/releases/download/editor-$VER/pga-editor-$VER.zip"
if curl -fsL --retry 3 -o "$TMP/pga-editor.zip" "$PATCHED"; then
  mkdir -p "$HERE/../vc-patch" && unzip -qo "$TMP/pga-editor.zip" -d "$HERE/../vc-patch"
else
  echo "PGA's copy of the editor could not be downloaded, so the stock editor (with its community links) is used."
fi
rm -rf "$TMP"
echo "VectorCraft $VER is in $OUT"
