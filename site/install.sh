#!/bin/sh
# Install Morse on a Mac or on Linux:
#
#   curl -fsSL https://trymorse.xyz/install.sh | sh
#
# What it does, in order:
#   1. finds the newest Morse release on GitHub that has this computer's file
#      (Mac: Apple silicon or Intel .zip; Linux: the x86_64 AppImage). That's
#      the latest release, or, while its files are still being built, the
#      newest one before it that has them. Morse 2 and later only.
#   2. downloads it and checks it against the release's SHA256SUMS
#   3. Mac: puts Morse.app in /Applications (or ~/Applications when
#      /Applications isn't writable). Linux: ~/Applications/Morse.AppImage
#   4. opens Morse
#
# A file downloaded with curl carries no quarantine flag, so macOS opens Morse
# without the "unidentified developer" prompt. Morse then updates itself from
# the newest release (app/updater.js, app/mac-updater.js).
#
# Settings, all optional:
#   MORSE_VERSION=2.0.6              install this version, not the newest
#   MORSE_INSTALL_DIR=/some/folder   where to put Morse
#   MORSE_NO_OPEN=1                  install, but don't open it
#
# Everything is inside main(), called on the last line, so a download that
# stops halfway runs nothing.

set -eu

REPO="https://github.com/sam-siavoshian/Morse"
API="https://api.github.com/repos/sam-siavoshian/Morse/releases?per_page=30"

say() { printf '%s\n' "$*"; }
fail() { printf 'Morse install: %s\n' "$*" >&2; exit 1; }

# Downloads url into file and prints the HTTP status (000: GitHub couldn't be
# reached at all).
get() { # url, file
  curl --proto '=https' --tlsv1.2 -sSL --retry 3 --retry-delay 2 -o "$2" -w '%{http_code}' "$1" 2>/dev/null || echo 000
}

fetch() { # url, file
  code=$(get "$1" "$2")
  case "$code" in
    200) ;;
    000*) fail "couldn't reach GitHub to download Morse. Check your connection and run this again." ;;
    *) fail "GitHub answered $code for $1. Run this again in a minute." ;;
  esac
}

# A version we install: v2.0.0 or later (v0.x and v1.x are the old Morse).
is_version() { printf '%s\n' "$1" | grep -Eq '^v([2-9]|[1-9][0-9]+)\.[0-9]+\.[0-9]+$'; }

# Whether release $1 lists $2 in its SHA256SUMS (saved to $3).
has_file() { # tag, name, sums file
  [ "$(get "$REPO/releases/download/$1/SHA256SUMS" "$3")" = 200 ] || return 1
  awk -v f="$2" '$2 == f || $2 == "*" f { found = 1 } END { exit !found }' "$3"
}

# Newest first: the tag of each stable release (not a pre-release) that has
# SHA256SUMS and a file ending in $1, from GitHub's list of releases.
tags_with() { # suffix
  get "$API" "$tmp/releases.json" > "$tmp/list-status"
  [ "$(cat "$tmp/list-status")" = 200 ] || return 0
  tr ',{}[]' '\n\n\n\n\n' < "$tmp/releases.json" | awk -v end="$1" '
    function value(line) { sub(/^[^:]*:[ \t]*/, "", line); gsub(/"/, "", line); gsub(/[ \t\r]/, "", line); return line }
    function done() { if (tag != "" && !pre && sums && file) print tag }
    /"tag_name"[ \t]*:/ { done(); tag = value($0); pre = 0; sums = 0; file = 0; next }
    /"prerelease"[ \t]*:[ \t]*true/ { pre = 1 }
    /"browser_download_url"[ \t]*:/ {
      u = value($0)
      if (u ~ /\/SHA256SUMS$/) sums = 1
      if (length(u) >= length(end) && substr(u, length(u) - length(end) + 1) == end) file = 1
    }
    END { done() }'
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else fail "no shasum or sha256sum here to check the download with."
  fi
}

# The newest release's tag (v2.0.6): where github.com/…/releases/latest leads.
latest_tag() {
  url=$(curl --proto '=https' --tlsv1.2 -fsSLI --retry 3 --retry-delay 2 -o /dev/null -w '%{url_effective}' "$REPO/releases/latest") \
    || fail "couldn't reach GitHub to find the newest Morse. Check your connection and run this again."
  printf '%s\n' "${url##*/}"
}

# The end of this computer's file name in a release (Morse-2.0.6-mac-arm64.zip).
suffix() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin)
      # A Terminal running under Rosetta reports x86_64 on an Apple silicon Mac.
      if [ "$arch" = "x86_64" ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then arch=arm64; fi
      case "$arch" in
        arm64) echo "-mac-arm64.zip" ;;
        x86_64) echo "-mac-x64.zip" ;;
        *) fail "this Mac reports an unknown processor ($arch)." ;;
      esac ;;
    Linux)
      [ "$arch" = "x86_64" ] || fail "Morse for Linux is only built for x86_64 (this computer is $arch)."
      echo "-linux-x86_64.AppImage" ;;
    *) fail "this script is for macOS and Linux. On Windows, run in PowerShell: irm https://trymorse.xyz/install.ps1 | iex" ;;
  esac
}

# This computer, in words, from its file's suffix.
describe() {
  case "$1" in
    -mac-arm64.zip) echo "a Mac with Apple silicon" ;;
    -mac-x64.zip) echo "an Intel Mac" ;;
    *) echo "Linux (x86_64)" ;;
  esac
}

install_mac() { # zip, tmp
  dir=${MORSE_INSTALL_DIR:-}
  if [ -z "$dir" ]; then
    if [ -w /Applications ]; then dir=/Applications; else dir="$HOME/Applications"; fi
  fi
  mkdir -p "$dir"
  ditto -x -k "$1" "$2/unpacked" || fail "couldn't unpack the download."
  [ -d "$2/unpacked/Morse.app" ] || fail "the download has no Morse.app in it."
  # Not needed for a curl download, but a copy made some other way may have one.
  xattr -dr com.apple.quarantine "$2/unpacked/Morse.app" 2>/dev/null || true

  if pgrep -x Morse >/dev/null 2>&1; then
    say "Closing Morse to replace it..."
    pkill -x Morse 2>/dev/null || true
    i=0; while pgrep -x Morse >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 0.5; i=$((i + 1)); done
  fi
  # Keep the old copy until the new one is in place, and put it back if that fails.
  if [ -e "$dir/Morse.app" ]; then mv "$dir/Morse.app" "$2/old.app" || fail "couldn't replace $dir/Morse.app. Quit Morse and run this again."; fi
  if ! mv "$2/unpacked/Morse.app" "$dir/Morse.app"; then
    [ -e "$2/old.app" ] && mv "$2/old.app" "$dir/Morse.app"
    fail "couldn't put Morse in $dir."
  fi
  say "Installed $dir/Morse.app"
  if [ "${MORSE_NO_OPEN:-}" != "1" ]; then open "$dir/Morse.app" || say "Open Morse from $dir to start."; fi
}

install_linux() { # appimage
  dir=${MORSE_INSTALL_DIR:-"$HOME/Applications"}
  mkdir -p "$dir"
  chmod 755 "$1"
  mv -f "$1" "$dir/Morse.AppImage" || fail "couldn't put Morse in $dir."
  say "Installed $dir/Morse.AppImage"
  if [ "${MORSE_NO_OPEN:-}" != "1" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    nohup "$dir/Morse.AppImage" >/dev/null 2>&1 &
  else
    say "Run $dir/Morse.AppImage to start it. (It needs FUSE 2: on Ubuntu, sudo apt install libfuse2.)"
  fi
}

main() {
  command -v curl >/dev/null 2>&1 || fail "curl is needed."
  end=$(suffix)
  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t morse)
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT TERM # stop here; the EXIT trap cleans up
  what=$(describe "$end")

  if [ -n "${MORSE_VERSION:-}" ]; then
    tag="v${MORSE_VERSION#v}"
    # The tag goes into a URL: only a plain version.
    is_version "$tag" || fail "\"${MORSE_VERSION}\" isn't a Morse version (like 2.0.6)."
    has_file "$tag" "Morse-${tag#v}$end" "$tmp/SHA256SUMS" || fail "Morse ${tag#v} has no download for $what."
  else
    tag=$(latest_tag)
    if ! { is_version "$tag" && has_file "$tag" "Morse-${tag#v}$end" "$tmp/SHA256SUMS"; }; then
      # The latest release's files may still be building: take the newest
      # release that has them.
      tag=""
      for t in $(tags_with "$end"); do
        if is_version "$t" && has_file "$t" "Morse-${t#v}$end" "$tmp/SHA256SUMS"; then tag=$t; break; fi
      done
      if [ -z "$tag" ]; then
        case "$(cat "$tmp/list-status" 2>/dev/null)" in
          200) fail "no Morse release has a download for $what yet. Try again in a little while." ;;
          000*) fail "couldn't reach GitHub to find Morse. Check your connection and run this again." ;;
          *) fail "GitHub didn't list Morse's releases (it answered $(cat "$tmp/list-status")). Run this again in a minute." ;;
        esac
      fi
    fi
  fi
  name="Morse-${tag#v}$end"
  RELEASE="$REPO/releases/download/$tag"

  say "Downloading Morse ${tag#v} ($name)..."
  fetch "$RELEASE/$name" "$tmp/$name"
  want=$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$want" ] || fail "the release lists no checksum for $name."
  got=$(sha256 "$tmp/$name")
  [ "$got" = "$want" ] || fail "the download doesn't match its checksum. Nothing was installed. Run this again."

  case "$name" in
    *.zip) install_mac "$tmp/$name" "$tmp" ;;
    *.AppImage) install_linux "$tmp/$name" ;;
  esac
  say "Done. Morse updates itself from here."
}

main "$@"
