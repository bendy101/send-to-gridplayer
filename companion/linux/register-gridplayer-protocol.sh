#!/usr/bin/env bash
# Registers the gridplayer: URL scheme on Linux (per-user, no root needed).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/GridPlayerProto"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP="$APPS_DIR/gridplayer-open.desktop"

mkdir -p "$INSTALL_DIR" "$APPS_DIR"
# Copy to a stable location so moving the extension folder doesn't break Exec=.
cp "$HERE/gridplayer-url.sh" "$INSTALL_DIR/gridplayer-url.sh"
cp "$HERE/../shared/gridplayer-mux.py" "$INSTALL_DIR/gridplayer-mux.py"
cp "$HERE/../shared/gridplayer-stripchat.py" "$INSTALL_DIR/gridplayer-stripchat.py"
cp "$HERE/../shared/gridplayer-referer.py" "$INSTALL_DIR/gridplayer-referer.py"
cp "$HERE/../shared/gridplayer-cbmaster.py" "$INSTALL_DIR/gridplayer-cbmaster.py"
chmod +x "$INSTALL_DIR/gridplayer-url.sh" "$INSTALL_DIR/gridplayer-mux.py" "$INSTALL_DIR/gridplayer-stripchat.py" "$INSTALL_DIR/gridplayer-referer.py" "$INSTALL_DIR/gridplayer-cbmaster.py"

cat > "$DESKTOP" <<DESK
[Desktop Entry]
Type=Application
Name=GridPlayerOpen
Comment=Open gridplayer: links in GridPlayer
Exec="$INSTALL_DIR/gridplayer-url.sh" %u
Terminal=false
NoDisplay=true
MimeType=x-scheme-handler/gridplayer;
DESK

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" || true
fi
xdg-mime default gridplayer-open.desktop x-scheme-handler/gridplayer

echo
echo "Registered gridplayer: -> $INSTALL_DIR/gridplayer-url.sh"
echo "Handler now: $(xdg-mime query default x-scheme-handler/gridplayer 2>/dev/null || echo unknown)"
echo "Next: restart Chrome, reload the 'Send to GridPlayer' extension, then right-click -> Open in GridPlayer."
echo "The first time, Chrome asks 'Open GridPlayerOpen?' - tick 'Always allow'."
