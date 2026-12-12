#!/usr/bin/env bash
# Run a benchmark on a private 1920x1080 Wayland display. No changes to desktop settings.
set -eu
if [ "$#" -eq 0 ]; then
  echo 'usage: scripts/bench-headless.sh bun tools/terminal-matrix.ts --grid 160x40' >&2
  exit 2
fi
runtime=$(mktemp -d)
trap 'rm -rf --one-file-system -- "$runtime"' EXIT
export XDG_RUNTIME_DIR="$runtime" XDG_CONFIG_HOME="$runtime/config" TT_BENCH_DISPLAY="weston-headless-${TT_WESTON_RENDERER:-gl}"
mkdir -p "$XDG_CONFIG_HOME"
export GIO_USE_VFS=local NO_AT_BRIDGE=1
# Leave out service directories so the private bus can't auto-start desktop services.
cat > "$runtime/dbus.conf" <<'CONF'
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="*"/>
  </policy>
</busconfig>
CONF
unset DISPLAY WAYLAND_DISPLAY WAYLAND_SOCKET XAUTHORITY DBUS_SESSION_BUS_ADDRESS TT_BENCH_CHECK_GLYPHS TT_IN_WINDOW
unset TERM_PROGRAM TERM_PROGRAM_VERSION COLORTERM NO_COLOR TMUX STY GHOSTTY_RESOURCES_DIR KITTY_WINDOW_ID
unset ALACRITTY_WINDOW_ID ALACRITTY_SOCKET WEZTERM_EXECUTABLE WEZTERM_UNIX_SOCKET VTE_VERSION
options=()
if command -v Xwayland >/dev/null; then options+=(--xwayland); fi
# Screenshot permission is confined to this temporary display.
for arg in "$@"; do
  if [[ "$arg" == --check-glyphs ]]; then options+=(--debug); export TT_BENCH_CHECK_GLYPHS=1; fi
done
dbus-run-session --config-file="$runtime/dbus.conf" -- weston --backend=headless --fake-seat --log="$runtime/weston.log" \
  --renderer="${TT_WESTON_RENDERER:-gl}" --width=1920 --height=1080 \
  --shell=kiosk --socket=tt-bench --idle-time=0 --no-config "${options[@]}" -- sh -c '
    grep "GL renderer:" "$XDG_RUNTIME_DIR/weston.log" || true
    "$@"
    echo "$?" > "$XDG_RUNTIME_DIR/status"
  ' sh "$@" || { cat "$runtime/weston.log" >&2; exit 1; }
if [[ ! -s "$runtime/status" ]]; then cat "$runtime/weston.log" >&2; exit 1; fi
exit "$(cat "$runtime/status")"
