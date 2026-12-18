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
# the newest release (app/updater.js, through the host's signed updates).
#
# Settings, all optional:
#   MORSE_VERSION=2.0.6              install this version, not the newest
#   MORSE_INSTALL_DIR=/some/folder   where to put Morse
#   MORSE_NO_OPEN=1                  install, but don't open it
#
# How it looks: on a terminal, a banner, a checklist that ticks itself off and
# a live download bar. Anywhere else (a pipe, a CI log, NO_COLOR set): plain
# lines with the same words and no escape codes at all.
#
# Everything is inside main(), called on the last line, so a download that
# stops halfway runs nothing.

set -eu

REPO="https://github.com/sam-siavoshian/Morse"
API="https://api.github.com/repos/sam-siavoshian/Morse/releases?per_page=30"

# --- How it looks ------------------------------------------------------------

# fancy=1: stdout is a terminal that takes escape codes, and NO_COLOR isn't set.
fancy=0
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then fancy=1; fi
# utf=1: the terminal can show ✓, ━ and the box-drawing banner.
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  *[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) utf=1 ;;
  *) utf=0 ;;
esac

ESC=$(printf '\033')
RST="" BOLD="" DIM="" CLR="" G1="" G2="" G3="" G4="" G5="" G6="" GREEN="" RED="" YELLOW="" TRACK=""
if [ "$fancy" = 1 ]; then
  # 24-bit color where the terminal says it has it, else xterm-256, else the basic 16.
  depth=8
  case "${COLORTERM:-}" in truecolor | 24bit) depth=24 ;; esac
  if [ "$depth" = 8 ]; then
    case "${TERM:-}" in
      *256color*) depth=256 ;;
      *) [ "$(tput colors 2>/dev/null || echo 8)" -ge 256 ] 2>/dev/null && depth=256 ;;
    esac
  fi
  color() { # r, g, b, xterm-256 index, basic code
    case "$depth" in
      24) printf '%s[38;2;%s;%s;%sm' "$ESC" "$1" "$2" "$3" ;;
      256) printf '%s[38;5;%sm' "$ESC" "$4" ;;
      *) printf '%s[%sm' "$ESC" "$5" ;;
    esac
  }
  RST="$ESC[0m" BOLD="$ESC[1m" DIM="$ESC[2m" CLR="$ESC[2K"
  # A sunrise, top to bottom: sky blue, lavender, peach.
  G1=$(color 125 211 252 117 96) # #7DD3FC
  G2=$(color 147 197 253 111 94) # #93C5FD
  G3=$(color 165 180 252 147 94) # #A5B4FC
  G4=$(color 196 181 253 183 95) # #C4B5FD
  G5=$(color 240 171 252 219 95) # #F0ABFC
  G6=$(color 253 186 116 216 93) # #FDBA74
  GREEN=$(color 134 239 172 121 92)
  RED=$(color 248 113 113 203 91)
  YELLOW=$(color 253 230 138 222 93)
  TRACK=$(color 63 63 70 238 90)
fi
if [ "$utf" = 1 ]; then
  OK="✓" BAD="✗" WARN="!" NEXT="↓" ARROW="›" ON="━" OFF="━" SPIN="⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"
else
  OK="+" BAD="x" WARN="!" NEXT="v" ARROW=">" ON="#" OFF="." SPIN="| / - \\"
fi

say() { printf '%s\n' "$*"; }

# The terminal's width (80 when it can't tell).
columns() {
  c=$(tput cols 2>/dev/null || echo 80)
  case "$c" in '' | *[!0-9]*) c=80 ;; esac
  echo "$c"
}

# POSIX sleep only promises whole seconds; every system Morse runs on takes 0.1.
nap() { sleep "$1" 2>/dev/null || sleep 1; }

banner() {
  if [ "$fancy" != 1 ]; then say "Morse installer"; return 0; fi
  printf '\n'
  if [ "$utf" = 1 ] && [ "$(columns)" -ge 48 ]; then
    # "MORSE" in the ANSI Shadow figlet font.
    printf '  %s%s%s\n' "$G1" '███╗   ███╗ ██████╗ ██████╗ ███████╗███████╗' "$RST"
    printf '  %s%s%s\n' "$G2" '████╗ ████║██╔═══██╗██╔══██╗██╔════╝██╔════╝' "$RST"
    printf '  %s%s%s\n' "$G3" '██╔████╔██║██║   ██║██████╔╝███████╗█████╗  ' "$RST"
    printf '  %s%s%s\n' "$G4" '██║╚██╔╝██║██║   ██║██╔══██╗╚════██║██╔══╝  ' "$RST"
    printf '  %s%s%s\n' "$G5" '██║ ╚═╝ ██║╚██████╔╝██║  ██║███████║███████╗' "$RST"
    printf '  %s%s%s\n' "$G6" '╚═╝     ╚═╝ ╚═════╝ ╚═╝  ╚═╝╚══════╝╚══════╝' "$RST"
  else
    # The same word in plain ASCII (figlet's standard font).
    printf '  %s%s%s\n' "$G1" ' __  __  ___  ____  ____  _____ ' "$RST"
    printf '  %s%s%s\n' "$G2" '|  \/  |/ _ \|  _ \/ ___|| ____|' "$RST"
    printf '  %s%s%s\n' "$G3" '| |\/| | | | | |_) \___ \|  _|  ' "$RST"
    printf '  %s%s%s\n' "$G5" '| |  | | |_| |  _ < ___) | |___ ' "$RST"
    printf '  %s%s%s\n' "$G6" '|_|  |_|\___/|_| \_\____/|_____|' "$RST"
  fi
  # MORSE in Morse code.
  if [ "$utf" = 1 ]; then morse='−− −−− ·−· ··· ·'; else morse='-- --- .-. ... .'; fi
  printf '\n  %s%s%s\n' "$DIM" "$morse" "$RST"
  printf '  %s%s%s\n\n' "$DIM" "Change any app on your computer by asking." "$RST"
}

# A step of the checklist. On a terminal, step shows a spinner next to the
# text until ok (a green tick) or fail (a red cross) replaces the line.
spin_pid=""
step() { # text
  [ "$fancy" = 1 ] || return 0
  stop_spin
  (
    while kill -0 $$ 2>/dev/null; do # stop if this script is gone
      for f in $SPIN; do
        printf '\r%s  %s%s%s %s%s%s' "$CLR" "$G1" "$f" "$RST" "$DIM" "$1" "$RST"
        nap 0.08
      done
    done
  ) &
  spin_pid=$!
}
stop_spin() {
  [ -n "$spin_pid" ] || return 0
  kill "$spin_pid" 2>/dev/null || true
  wait "$spin_pid" 2>/dev/null || true
  spin_pid=""
}
ok() { # text: the step is done
  stop_spin
  if [ "$fancy" = 1 ]; then printf '\r%s  %s%s%s %s\n' "$CLR" "$GREEN" "$OK" "$RST" "$1"; else say "$1"; fi
}
note() { # text: something to know, not a step
  stop_spin
  if [ "$fancy" = 1 ]; then printf '\r%s  %s%s%s %s\n' "$CLR" "$G1" "$ARROW" "$RST" "$1"; else say "$1"; fi
}
warn() { # text
  stop_spin
  if [ "$fancy" = 1 ]; then printf '\r%s  %s%s%s %s\n' "$CLR" "$YELLOW" "$WARN" "$RST" "$1"; else say "$1"; fi
}

fail() {
  stop_spin
  if [ "$fancy" = 1 ] && [ -t 2 ]; then
    # Same words, first letter up, after a red cross.
    msg=$(printf '%s\n' "$*" | awk '{ print toupper(substr($0, 1, 1)) substr($0, 2) }')
    printf '\r%s  %s%s%s %s\n' "$CLR" "$RED" "$BAD" "$RST" "$msg" >&2
  else
    printf 'Morse install: %s\n' "$*" >&2
  fi
  exit 1
}

# Sizes: $_mb is bytes in MB with one decimal (12.3); size() prints 12.3 MB or 512 KB.
mb() { _mb=$(($1 * 10 / 1048576)); _mb="$((_mb / 10)).$((_mb % 10))"; }
size() { if [ "$1" -ge 1048576 ]; then mb "$1"; echo "$_mb MB"; else echo "$((($1 + 1023) / 1024)) KB"; fi; }
bytes() { if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; else echo 0; fi; }
secs() { # 9s, 8m 56s
  if [ "$1" -ge 60 ]; then echo "$(($1 / 60))m $(($1 % 60))s"
  elif [ "$1" -ge 1 ]; then echo "${1}s"
  else echo "<1s"
  fi
}
speed() { if [ "$1" -ge 1048576 ]; then mb "$1"; echo "$_mb MB/s"; else echo "$(($1 / 1024)) KB/s"; fi; }

# $_bar: a bar $3 cells wide; cells $1 to $2 (not including $2) are lit in the
# sunrise colors, left to right, and the rest are a dim track.
bar() { # from, to, width
  _bar="" _last="" i=0
  while [ "$i" -lt "$3" ]; do
    if [ "$i" -ge "$1" ] && [ "$i" -lt "$2" ]; then
      case $((i * 6 / $3)) in 0) c=$G1 ;; 1) c=$G2 ;; 2) c=$G3 ;; 3) c=$G4 ;; 4) c=$G5 ;; *) c=$G6 ;; esac
      ch=$ON
    else
      c=$TRACK ch=$OFF
    fi
    if [ "$c" != "$_last" ]; then _bar="$_bar$c" _last=$c; fi
    _bar="$_bar$ch"
    i=$((i + 1))
  done
  _bar="$_bar$RST"
}

# --- Getting Morse -----------------------------------------------------------

# Downloads url into file and prints the HTTP status (000: GitHub couldn't be
# reached at all).
get() { # url, file
  curl --proto '=https' --tlsv1.2 -sSL --retry 3 --retry-delay 2 -o "$2" -w '%{http_code}' "$1" 2>/dev/null || echo 000
}

# Stops unless the HTTP status get printed is 200.
check() { # status, url
  case "$1" in
    200) ;;
    000) fail "couldn't reach GitHub to download Morse. Check your connection and run this again." ;;
    # get adds 000 when curl fails after GitHub answered: the download stopped partway.
    *000) fail "the download stopped partway. Check your connection and run this again." ;;
    *) fail "GitHub answered $1 for $2. Run this again in a minute." ;;
  esac
}

fetch() { # url, file
  code=$(get "$1" "$2")
  check "$code" "$1"
}

# fetch with a live bar: the same curl runs in the background while the file
# it writes is measured about ten times a second. Its status lands in a file,
# read once it's done, so the outcome is exactly fetch's.
dl_pid=""
fetch_live() { # url, file
  if [ "$fancy" != 1 ]; then fetch "$1" "$2"; return 0; fi
  # The size, from a HEAD request (%header needs curl 7.84). Unknown: 0, and
  # the bar sweeps back and forth instead of filling.
  total=$(curl --proto '=https' --tlsv1.2 -sIL --max-time 15 -o /dev/null -w '%header{content-length}' "$1" 2>/dev/null || true)
  case "$total" in '' | *[!0-9]*) total=0 ;; esac

  : > "$tmp/status"
  curl --proto '=https' --tlsv1.2 -sSL --retry 3 --retry-delay 2 -o "$2" -w '%{http_code}' "$1" > "$tmp/status" 2>/dev/null &
  dl_pid=$!

  w=$(($(columns) - 42))
  if [ "$w" -gt 30 ]; then w=30; elif [ "$w" -lt 8 ]; then w=8; fi
  started=$(date +%s) tick=0 rate="" window=0 window_s=$started window_b=0
  # curl writes its status when it ends: that, or curl being gone, ends the loop.
  while [ ! -s "$tmp/status" ] && kill -0 "$dl_pid" 2>/dev/null; do
    have=$(bytes "$2")
    # Speed over the last whole second.
    now=$(date +%s)
    if [ "$now" != "$window_s" ]; then
      if [ "$window" = 1 ]; then
        per=$(((have - window_b) / (now - window_s)))
        [ "$per" -ge 0 ] || per=0 # curl started over (--retry)
        rate="  $DIM$(speed "$per")$RST"
      fi
      window=1 window_s=$now window_b=$have
    fi
    mb "$have"; done_mb=$_mb
    if [ "$total" -gt 0 ]; then
      pct=$((have * 100 / total)); [ "$pct" -le 100 ] || pct=100
      bar 0 $((pct * w / 100)) "$w"
      mb "$total"
      printf '\r%s    %s %s%3d%%%s  %s%s / %s MB%s%s' "$CLR" "$_bar" "$BOLD" "$pct" "$RST" "$DIM" "$done_mb" "$_mb" "$RST" "$rate"
    else
      len=$((w / 4)); at=$((tick % (w + len) - len))
      bar "$at" $((at + len)) "$w"
      printf '\r%s    %s  %s%s MB%s%s' "$CLR" "$_bar" "$DIM" "$done_mb" "$RST" "$rate"
    fi
    tick=$((tick + 1))
    nap 0.1
  done
  rc=0
  wait "$dl_pid" || rc=$?
  dl_pid=""
  code=$(cat "$tmp/status")
  # As in get: a curl that failed adds 000.
  [ "$rc" = 0 ] || code="${code}000"
  check "$code" "$1"
  took=$(($(date +%s) - started))
  ok "Downloaded $(size "$(bytes "$2")") in $(secs "$took")"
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

# Morse's default shortcut on this computer (the app's settings.js).
shortcut() {
  case "$1" in
    *.zip) if [ "$utf" = 1 ]; then echo "⌥ Space"; else echo "Option+Space"; fi ;;
    *) echo "Ctrl+Shift+Space" ;;
  esac
}

install_mac() { # zip, tmp
  dir=${MORSE_INSTALL_DIR:-}
  if [ -z "$dir" ]; then
    if [ -w /Applications ]; then dir=/Applications; else dir="$HOME/Applications"; fi
  fi
  mkdir -p "$dir"
  step "Unpacking Morse"
  ditto -x -k "$1" "$2/unpacked" || fail "couldn't unpack the download."
  [ -d "$2/unpacked/Morse.app" ] || fail "the download has no Morse.app in it."
  # Not needed for a curl download, but a copy made some other way may have one.
  xattr -dr com.apple.quarantine "$2/unpacked/Morse.app" 2>/dev/null || true

  if pgrep -x Morse >/dev/null 2>&1; then
    step "Closing Morse to replace it"
    pkill -x Morse 2>/dev/null || true
    i=0; while pgrep -x Morse >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 0.5; i=$((i + 1)); done
    if pgrep -x Morse >/dev/null 2>&1; then warn "Morse is still open. Quit it and open it again to use the new copy."; else ok "Closed the Morse that was open"; fi
  fi
  step "Putting Morse in $dir"
  # Keep the old copy until the new one is in place, and put it back if that fails.
  if [ -e "$dir/Morse.app" ]; then mv "$dir/Morse.app" "$2/old.app" || fail "couldn't replace $dir/Morse.app. Quit Morse and run this again."; fi
  if ! mv "$2/unpacked/Morse.app" "$dir/Morse.app"; then
    [ -e "$2/old.app" ] && mv "$2/old.app" "$dir/Morse.app"
    fail "couldn't put Morse in $dir."
  fi
  ok "Installed in $dir/Morse.app"
  if [ "${MORSE_NO_OPEN:-}" != "1" ]; then
    if open "$dir/Morse.app"; then ok "Opening Morse"; else warn "Open Morse from $dir to start."; fi
  fi
}

install_linux() { # appimage
  dir=${MORSE_INSTALL_DIR:-"$HOME/Applications"}
  mkdir -p "$dir"
  chmod 755 "$1"
  mv -f "$1" "$dir/Morse.AppImage" || fail "couldn't put Morse in $dir."
  ok "Installed in $dir/Morse.AppImage"
  if [ "${MORSE_NO_OPEN:-}" != "1" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    nohup "$dir/Morse.AppImage" >/dev/null 2>&1 &
    ok "Opening Morse"
  else
    note "Run $dir/Morse.AppImage to start it. (It needs FUSE 2: on Ubuntu, sudo apt install libfuse2.)"
  fi
}

# --- main --------------------------------------------------------------------

tmp=""
stopped=0
# On every way out: stop the spinner and the download, give the cursor back,
# and delete the temporary folder.
cleanup() {
  stop_spin
  if [ -n "$dl_pid" ]; then
    kill "$dl_pid" 2>/dev/null || true
    wait "$dl_pid" 2>/dev/null || true
  fi
  if [ "$fancy" = 1 ]; then
    printf '\r%s%s[?25h' "$CLR" "$ESC"
    if [ "$stopped" = 1 ]; then printf '  %s%s%s Stopped.\n' "$RED" "$BAD" "$RST"; fi
  fi
  [ -z "$tmp" ] || rm -rf "$tmp"
}

main() {
  began=$(date +%s)
  banner
  command -v curl >/dev/null 2>&1 || fail "curl is needed."
  end=$(suffix)
  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t morse)
  trap cleanup EXIT
  trap 'stopped=1; exit 130' INT TERM # stop here; the EXIT trap cleans up
  what=$(describe "$end")
  # No blinking cursor under the spinner and the bar (cleanup shows it again).
  if [ "$fancy" = 1 ]; then printf '%s[?25l' "$ESC"; fi

  if [ -n "${MORSE_VERSION:-}" ]; then
    tag="v${MORSE_VERSION#v}"
    # The tag goes into a URL: only a plain version.
    is_version "$tag" || fail "\"${MORSE_VERSION}\" isn't a Morse version (like 2.0.6)."
    step "Looking for Morse ${tag#v} for $what"
    has_file "$tag" "Morse-${tag#v}$end" "$tmp/SHA256SUMS" || fail "Morse ${tag#v} has no download for $what."
  else
    step "Finding the newest Morse for $what"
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
  ok "Found Morse ${tag#v} for $what"

  if [ "$fancy" = 1 ]; then
    printf '  %s%s%s Downloading Morse %s %s(%s)%s\n' "$G1" "$NEXT" "$RST" "${tag#v}" "$DIM" "$name" "$RST"
  else
    say "Downloading Morse ${tag#v} ($name)..."
  fi
  fetch_live "$RELEASE/$name" "$tmp/$name"
  if [ "$fancy" != 1 ]; then say "Downloaded $(size "$(bytes "$tmp/$name")")"; fi

  step "Checking against SHA256SUMS"
  want=$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$want" ] || fail "the release lists no checksum for $name."
  got=$(sha256 "$tmp/$name")
  [ "$got" = "$want" ] || fail "the download doesn't match its checksum. Nothing was installed. Run this again."
  ok "Checked against SHA256SUMS"

  case "$name" in
    *.zip) install_mac "$tmp/$name" "$tmp" ;;
    *.AppImage) install_linux "$tmp/$name" ;;
  esac

  hint="Press $(shortcut "$name") in any app to open Morse."
  if [ "$fancy" = 1 ]; then
    took=$(($(date +%s) - began))
    printf '\n  %s%sMorse %s is ready.%s %sDone in %s.%s\n' "$BOLD" "$G1" "${tag#v}" "$RST" "$DIM" "$(secs "$took")" "$RST"
    printf '  %s%s%s\n' "$DIM" "$hint" "$RST"
    printf '  %s%s%s\n\n' "$DIM" "Morse updates itself from here." "$RST"
  else
    say "Morse ${tag#v} is ready."
    say "$hint"
    say "Done. Morse updates itself from here."
  fi
}

main "$@"
