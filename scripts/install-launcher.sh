#!/usr/bin/env bash
# Adds "Magic Load Panel" to the GNOME app grid (~/.local/share/applications).
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ELECTRON="$APP_DIR/node_modules/electron/dist/electron"
[ -x "$ELECTRON" ] || { echo "Run 'npm install' first" >&2; exit 1; }
DEST="$HOME/.local/share/applications/magic-load-panel.desktop"
mkdir -p "$(dirname "$DEST")"
cat > "$DEST" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Magic Load Panel
Comment=Системный монитор в трее
Exec="$ELECTRON" --no-sandbox --ozone-platform=x11 "$APP_DIR"
Icon=$APP_DIR/assets/icon.svg
Categories=System;Monitor;
Keywords=cpu;gpu;ram;monitor;htop;
StartupNotify=false
DESKTOP
echo "Installed $DEST"
