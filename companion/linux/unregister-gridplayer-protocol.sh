#!/usr/bin/env bash
set -euo pipefail
INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/GridPlayerProto"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
rm -f "$APPS_DIR/gridplayer-open.desktop"
rm -rf "$INSTALL_DIR"
# clear the mime default if it still points at us
MIMEAPPS="${XDG_CONFIG_HOME:-$HOME/.config}/mimeapps.list"
if [ -f "$MIMEAPPS" ]; then sed -i '/x-scheme-handler\/gridplayer=gridplayer-open.desktop/d' "$MIMEAPPS"; fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS_DIR" || true
echo "Removed gridplayer: handler. Restart Chrome to clear its cached handler."
