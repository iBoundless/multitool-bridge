#!/bin/sh
# Installs and starts the user service that keeps MultiTool with the bridge plugin running.
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
for f in /opt/MultiTool/multitool /usr/bin/xvfb-run; do
  [ -x "$f" ] || { echo "Missing $f" >&2; exit 1; }
done
dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
unit=$dir/multitool-bridge.service
mkdir -p "$dir"
rm -f "$unit" "$dir/default.target.wants/multitool-bridge.service"
cat > "$unit" <<EOF
[Unit]
Description=MultiTool model bridge for OpenCode

[Service]
ExecStart="$repo/deploy/run.sh"
Restart=on-failure
RestartSec=10
KillMode=control-group
TimeoutStopSec=20

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now multitool-bridge
echo "Add \"$repo\" to \"plugins\" in ~/.config/opencode/opencode.json"
