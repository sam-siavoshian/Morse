#!/usr/bin/env bash
# Makes the site's pictures from the real app screenshots in docs/screenshots/v2.
# The results are committed under site/assets/img, so the site build needs no
# image tools. Run again after the screenshots change:
#
#   bash site/tools/make-images.sh && node site/tools/make-og.js
#
# Needs ImageMagick (convert) with WebP support.
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=docs/screenshots/v2
OUT=site/assets/img
mkdir -p "$OUT"

# name  source-stem  crop (WxH+X+Y on the 2400x1520 original, or "full")
shot() {
  local name=$1 stem=$2 crop=$3 width=$4
  for theme in light dark; do
    local src="$SRC/$stem-$theme.png"
    [ -f "$src" ] || src="$SRC/$stem.png"
    local args=()
    [ "$crop" != full ] && args+=(-crop "$crop" +repage)
    convert "$src" "${args[@]}" -resize "${width}x>" -strip -quality 82 "$OUT/$name-$theme.webp"
  done
}

shot hero     overlay-preview      full               1600
shot ask      overlay-bar-typed    1600x360+400+1130  1200
shot working  overlay-working      1600x580+400+905   1200
shot keep     overlay-mods         1600x760+400+725   1200
shot models   overlay-models-open  1600x575+400+918   1200

# Finished features from the end-to-end runs (light only; they are real
# windows, not themed by Morse).
# Cropped to the part that shows the feature (the originals are 3000x1840).
convert "$SRC/e2e-archive-search-preview.png" -crop 1500x945+750+840 +repage -resize 1200x -strip -quality 82 "$OUT/archive.webp"
convert "$SRC/e2e-tabs-saved-list.png" -crop 2235x520+750+1310 +repage -resize 1400x -strip -quality 82 "$OUT/tabs.webp"



# Narrow versions for phones: just the part that matters, so it stays legible.
shot hero-narrow overlay-preview   1600x580+400+892   1000
convert "$SRC/e2e-tabs-saved-list.png" -crop 740x320+2238+1505 +repage -strip -quality 82 "$OUT/tabs-narrow.webp"
ls -la "$OUT"

# The pictures in the docs on the site (/docs, site/docs-pages.js): each
# screenshot those docs show, light and dark, at most 1200 wide, and their
# sizes in sizes.json so the pages can reserve the space.
DOCS_OUT="$OUT/docs"
rm -rf "$DOCS_OUT" && mkdir -p "$DOCS_OUT"
for stem in $(grep -oh 'screenshots/v2/[a-z0-9-]*\.png' docs/getting-started.md docs/desktop-app.md docs/features.md docs/morse-backend.md docs/troubleshooting.md | sed -E 's#screenshots/v2/##; s#-(light|dark)\.png$##; s#\.png$##' | sort -u); do
  for theme in light dark; do
    src="$SRC/$stem-$theme.png"
    [ -f "$src" ] && convert "$src" -resize "1200x>" -strip -quality 82 "$DOCS_OUT/$stem-$theme.webp"
  done
done
{ echo "{"; identify -format '  "%t": [%w, %h],\n' "$DOCS_OUT"/*.webp | sed '$ s/,$//'; echo "}"; } > "$DOCS_OUT/sizes.json"
