#!/usr/bin/env bash
# Installs the extension for the current user.
#   ./install.sh                      install / update
#   ./install.sh --disable-ubuntu-dock   also switch off Ubuntu's built-in dock
set -euo pipefail

UUID="liquid-glass-dock@local"
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$DEST/schemas"
cp "$SRC"/metadata.json "$SRC"/extension.js "$SRC"/dock.js "$SRC"/prefs.js "$SRC"/stylesheet.css "$DEST/"
cp "$SRC"/schemas/*.gschema.xml "$DEST/schemas/"
glib-compile-schemas "$DEST/schemas"

if [[ "${1:-}" == "--disable-ubuntu-dock" ]]; then
  gnome-extensions disable ubuntu-dock@ubuntu.com 2>/dev/null || true
fi

echo "Installed to $DEST"
echo
echo "Next steps:"
echo "  1. Log out and back in (required on Wayland the first time)."
echo "  2. gnome-extensions enable $UUID"
echo "  3. gnome-extensions disable ubuntu-dock@ubuntu.com   # avoid two docks"
echo "  Settings: gnome-extensions prefs $UUID"
