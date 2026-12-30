#!/bin/sh
# Starts MultiTool in its own profile on a virtual display with the bridge plugin.
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
base=${MTB_BASE:-$HOME/.local/share/multitool-bridge}
runtime=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/multitool-bridge
home=$base/home
umask 077
mkdir -p "$home/.config/gigatool" "$runtime/work"
sed "s|@REPO@|$repo|" "$repo/deploy/multitool.json" > "$home/.config/gigatool/opencode.json"
cd "$home"
exec env -i PATH=/usr/bin:/bin HOME="$home" LANG=ru_RU.UTF-8 \
  XDG_CONFIG_HOME="$home/.config" XDG_DATA_HOME="$home/.local/share" \
  XDG_CACHE_HOME="$home/.cache" XDG_STATE_HOME="$home/.local/state" \
  MULTITOOL_NO_AUTO_UPDATE=1 OPENCODE_DISABLE_PROJECT_CONFIG=1 \
  OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_EXTERNAL_SKILLS=1 \
  MTB_SOCKET="$runtime/bridge.sock" MTB_WORK="$runtime/work" MTB_STATE="$base/sessions" \
  xvfb-run -a -s "-screen 0 1024x768x24 -nolisten tcp" /opt/MultiTool/multitool --disable-gpu
