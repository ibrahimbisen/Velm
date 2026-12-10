#!/bin/bash
# Build the browser client into web/dist.
#
#     scripts/build-web.sh                          # the shipping bundle (profile `web`)
#     VELM_WEB_PROFILE=dev scripts/build-web.sh     # unoptimised, for a quick look only
#
# On the shared development machine every heavy Velm job goes through the lock, so the
# exact command there is:
#
#     ~/Developer/velm-lock.sh scripts/build-web.sh
#
# `web/` is the source — index.html, selftest.js, probe.html — and `web/dist` is entirely
# generated, which is why it is git-ignored and why nothing may be edited there. Editing
# `web/dist/index.html` and then running this loses the edit, silently, which is exactly the
# kind of thing that costs an hour.
#
# ⚠ The wasm-bindgen CLI's version must match the `wasm-bindgen` crate in Cargo.lock
# *exactly*. A mismatch produces a runtime "invalid import" that reads like an application
# bug, so it is checked here rather than discovered in a browser console. Install the one the
# lock file names, pinned and reproducible:
#
#     cargo install --locked wasm-bindgen-cli --version <the version Cargo.lock names>
#
# # Reproducible
#
# - `cargo build --locked`: the bundle is built from exactly the dependency versions in
#   Cargo.lock, or the build stops. An unlocked build of a wasm bundle is the one place a
#   transitive bump changes what ships without anybody having edited anything.
# - **The target directory is asked for, never assumed.** This used to read the wasm from
#   `target/wasm32-unknown-unknown/…`, which is wrong the moment `CARGO_TARGET_DIR` is set —
#   and `velm-lock.sh` sets it for every job — so the script copied a *stale* wasm left in
#   `./target` by some earlier build, or failed. `CARGO_TARGET_DIR`, then `cargo metadata`,
#   are the authority on where cargo actually wrote.
# - **Every file this script wrote last time and does not write this time is removed**, and
#   nothing else is: `web/dist/.bundle-files` lists them. A module dropped from the copy list
#   below would otherwise ship for ever from a stale copy. `board.bin` and `blobs/`, which a
#   person exports into `web/dist` by hand (see the end of this file), are never in that list
#   and are never touched — a board snapshot is real board content.
set -euo pipefail
cd "$(dirname "$0")/.."

want=$(awk '/^name = "wasm-bindgen"$/{getline; gsub(/[",]/,""); print $3; exit}' Cargo.lock)
have=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}' || true)
if [ -z "$have" ]; then
  echo "wasm-bindgen is not installed. Install the version the lock file names:" >&2
  echo "  cargo install --locked wasm-bindgen-cli --version $want" >&2
  exit 1
fi
if [ "$want" != "$have" ]; then
  echo "wasm-bindgen CLI is $have and Cargo.lock says $want." >&2
  echo "  cargo install --locked wasm-bindgen-cli --version $want" >&2
  exit 1
fi

profile="${VELM_WEB_PROFILE:-web}"
case "$profile" in
  web|dev|release) ;;
  *) echo "VELM_WEB_PROFILE must be web, dev or release (got '$profile')." >&2; exit 1 ;;
esac
# Cargo calls the dev profile's output directory `debug`.
profile_dir="$profile"
[ "$profile" = dev ] && profile_dir=debug

# Where cargo writes. `CARGO_TARGET_DIR` when it is set (relative to the workspace, as cargo
# reads it), otherwise whatever `cargo metadata` reports — which also covers a
# `build.target-dir` in a config file this script has never heard of.
#
# Windows (Git Bash, as on the release runner): an absolute `CARGO_TARGET_DIR` starts with a
# drive (`D:\…` or `D:/…`), and `cargo metadata` writes the path as JSON, every `\` doubled —
# so the doubled backslashes become `/`, which Git Bash and cargo both read.
if [ -n "${CARGO_TARGET_DIR:-}" ]; then
  case "$CARGO_TARGET_DIR" in
    /*|[A-Za-z]:[\\/]*) target_dir="$CARGO_TARGET_DIR" ;;
    *) target_dir="$PWD/$CARGO_TARGET_DIR" ;;
  esac
else
  target_dir=$(cargo metadata --format-version 1 --no-deps \
    | sed -n 's/.*"target_directory":"\([^"]*\)".*/\1/p' | sed 's/\\\\/\//g')
  [ -n "$target_dir" ] || target_dir="$PWD/target"
fi

# ⚠ Checked before the long build rather than after it: a page named in the list that does
# not exist is a bundle that would boot without it.
#
# A fixed list, not a glob, so a new page has to be named here — which is the point: a
# `web/*.html` glob would also copy `probe.html`, a diagnostic that has no business in a
# deployed bundle, and a `web/*.js` glob would ship `web/tests/`. `boards.html` is the front
# door and its boot is `shell.js` (the library and the board tabs); `index.html` is one board
# and its boot is `viewer.js`; `embed.js` is the host-app handshake both of them load, and
# `theme-early.js` the theme before the first paint. `tokens.css` is every colour, and
# `status.js` the board's designed loading and error states. `links.js` fills a board's link
# cards in from velmd's link-preview route.
pages=(
  index.html boards.html home.html signin.html tokens.css
  theme-early.js embed.js viewer.js shell.js boards.js filing.js library-ui.js status.js
  selftest.js chrome.js find.js signin.js tools.js inspect.js pictures.js icons.js links.js
)
for page in "${pages[@]}"; do
  if [ ! -f "web/$page" ]; then
    echo "web/$page is in the bundle list and does not exist." >&2
    exit 1
  fi
done

# Modules being written alongside this list: shipped when they exist, so the bundle does not
# fail to build before they land. Every page imports them behind a check and works without
# them. VG's export, history, Miro import, search and PNG; VA's fonts.js (the machine's faces
# for scripts and emoji Inter lacks, QA-4); VP-ARRANGE's arrange.js; VP-VIEW's palette,
# minimap, presentation, start view, settings and their two mount points.
optional=(
  export.js history.js import.js search.js png.js
  fonts.js
  arrange.js
  commands.js commands-table.js palette.js minimap.js present.js startview.js settings.js
  board-extras.js shell-extras.js
)
for page in "${optional[@]}"; do
  if [ -f "web/$page" ]; then pages+=("$page"); fi
done

# The interface face, Inter Variable, which `tokens.css` loads from `fonts/` — and its licence.
# The SIL Open Font License 1.1 lets the fonts be redistributed only with the licence beside
# them, so `fonts/OFL.txt` ships wherever a font does, and a bundle with a font and no licence
# is refused here rather than shipped.
fonts=()
for font in web/fonts/*.woff2; do
  [ -f "$font" ] && fonts+=("${font#web/}")
done
if [ "${#fonts[@]}" -gt 0 ]; then
  if [ ! -f web/fonts/OFL.txt ]; then
    echo "web/fonts has fonts and no OFL.txt: their licence (SIL OFL 1.1) must ship with them." >&2
    exit 1
  fi
  fonts+=(fonts/OFL.txt)
fi

cargo build --locked --profile "$profile" --target wasm32-unknown-unknown -p vellum-web
wasm="$target_dir/wasm32-unknown-unknown/$profile_dir/vellum_web.wasm"
if [ ! -f "$wasm" ]; then
  echo "cargo finished but $wasm is not there." >&2
  exit 1
fi

mkdir -p web/dist
wasm-bindgen --target web --no-typescript --out-dir web/dist "$wasm"
cp "${pages[@]/#/web/}" web/dist/
if [ "${#fonts[@]}" -gt 0 ]; then
  mkdir -p web/dist/fonts
  cp "${fonts[@]/#/web/}" web/dist/fonts/
fi

# The commit this bundle was built from, so the *bundle* can be identified on its own.
# It has to be separate from the binary's stamp rather than folded into it: the server and
# the browser client legitimately rebuild on different commits — a change under `crates/velmd`
# rebuilds one and not the other, and `vellum-web` the reverse — so one number cannot answer
# for both, and the deploy checks them separately. `-dirty` when what was built is not what
# the commit holds, because a bundle stamped with a clean hash it does not match is a bundle
# that cannot be reproduced from its own label.
rev=$(git rev-parse HEAD 2>/dev/null || echo unknown)
if [ "$rev" != unknown ] && ! git diff --quiet HEAD -- web crates Cargo.lock Cargo.toml 2>/dev/null; then
  rev="$rev-dirty"
fi
echo "$rev" > web/dist/version.txt

# What this run wrote, and the stale half of what the last run wrote.
written=(vellum_web.js vellum_web_bg.wasm version.txt "${pages[@]}" ${fonts[@]+"${fonts[@]}"})
if [ -f web/dist/.bundle-files ]; then
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    keep=0
    for now in "${written[@]}"; do
      if [ "$now" = "$old" ]; then keep=1; break; fi
    done
    # Only a plain file name this script could have written: never a path, never a board.
    case "$old" in */*|board.bin|blobs|.*) keep=1 ;; esac
    [ "$keep" = 1 ] || rm -f "web/dist/$old"
  done < web/dist/.bundle-files
fi
printf '%s\n' "${written[@]}" > web/dist/.bundle-files

echo "web/dist ready ($profile) — $(du -h web/dist/vellum_web_bg.wasm | cut -f1) of wasm, $rev"
echo "A board and its pictures are not built, they are exported:"
echo "  cargo run --release -p velmd -- snapshot --board COPY.vellum --out web/dist/board.bin"
echo "  cargo run --release -p velmd -- blobs --board COPY.vellum --blobs BLOBS --out web/dist/blobs"
