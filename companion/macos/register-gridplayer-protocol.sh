#!/usr/bin/env bash
# Registers the gridplayer: URL scheme on macOS (per-user, no admin needed).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="$HOME/Library/Application Support/GridPlayerProto"
APP="$DEST_DIR/GridPlayerOpen.app"
PLIST="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

[ "$(uname)" = "Darwin" ] || { echo "This script is for macOS only." >&2; exit 1; }
command -v osacompile >/dev/null || { echo "osacompile not found." >&2; exit 1; }

mkdir -p "$DEST_DIR"
rm -rf "$APP"
osacompile -o "$APP" "$HERE/launcher.applescript"
# ffmpeg mux helper used by the launcher (separate audio + video renditions -> one MPEG-TS stream)
cp "$HERE/../shared/gridplayer-mux.py" "$DEST_DIR/gridplayer-mux.py"
chmod +x "$DEST_DIR/gridplayer-mux.py"
# Stripchat / xhamsterlive loopback playlist helper
cp "$HERE/../shared/gridplayer-stripchat.py" "$DEST_DIR/gridplayer-stripchat.py"
chmod +x "$DEST_DIR/gridplayer-stripchat.py"
cp "$HERE/../shared/gridplayer-referer.py" "$DEST_DIR/gridplayer-referer.py"
chmod +x "$DEST_DIR/gridplayer-referer.py"
# Chaturbate token-master loopback helper
cp "$HERE/../shared/gridplayer-cbmaster.py" "$DEST_DIR/gridplayer-cbmaster.py"
chmod +x "$DEST_DIR/gridplayer-cbmaster.py"

# osacompile does not declare URL schemes: add them to Info.plist.
"$PB" -c "Delete :CFBundleURLTypes" "$PLIST" 2>/dev/null || true
"$PB" -c "Add :CFBundleURLTypes array" "$PLIST"
"$PB" -c "Add :CFBundleURLTypes:0 dict" "$PLIST"
"$PB" -c "Add :CFBundleURLTypes:0:CFBundleURLName string 'GridPlayer Protocol'" "$PLIST"
"$PB" -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PLIST"
"$PB" -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string gridplayer" "$PLIST"
for kv in "CFBundleIdentifier:com.gridplayeropen.app" "CFBundleName:GridPlayerOpen"; do
  k="${kv%%:*}"; v="${kv#*:}"
  "$PB" -c "Set :$k $v" "$PLIST" 2>/dev/null || "$PB" -c "Add :$k string $v" "$PLIST"
done
# Hide from Dock/app switcher (background-only helper).
"$PB" -c "Add :LSUIElement bool true" "$PLIST" 2>/dev/null || "$PB" -c "Set :LSUIElement true" "$PLIST"

# Editing the plist invalidates the signature: re-sign ad hoc (needed on Apple Silicon).
codesign --force --deep -s - "$APP" >/dev/null 2>&1 || true

"$LSREGISTER" -f "$APP"

echo
echo "Registered gridplayer: -> $APP"
if [ ! -d /Applications/GridPlayer.app ]; then
  echo "NOTE: /Applications/GridPlayer.app was not found. Install GridPlayer first."
fi
echo "Next: restart Chrome, reload the 'Send to GridPlayer' extension, then right-click -> Open in GridPlayer."
echo "The first time, Chrome asks 'Open GridPlayerOpen?' - tick 'Always allow'."
