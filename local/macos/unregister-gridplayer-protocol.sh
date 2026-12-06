#!/usr/bin/env bash
set -euo pipefail
APP="$HOME/Library/Application Support/GridPlayerProto/GridPlayerOpen.app"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
if [ -d "$APP" ]; then
  "$LSREGISTER" -u "$APP" 2>/dev/null || true
  rm -rf "$APP"
fi
rmdir "$HOME/Library/Application Support/GridPlayerProto" 2>/dev/null || true
echo "Removed GridPlayerOpen.app and unregistered gridplayer:. Restart Chrome to clear its cached handler."
