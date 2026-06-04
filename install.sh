#!/usr/bin/env bash
# Install the Claude Usage GNOME Shell extension for the current user.
set -euo pipefail

UUID="claude-usage@extensions"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$UUID"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

if [[ ! -d "$SRC" ]]; then
    echo "error: source dir not found: $SRC" >&2
    exit 1
fi

echo "Installing $UUID -> $DEST"
rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$SRC"/. "$DEST"/

echo "Compiling settings schema"
glib-compile-schemas "$DEST/schemas"

echo
echo "Installed. Next:"
echo "  • X11:    press Alt+F2, type 'r', Enter to reload GNOME Shell."
echo "  • Wayland: log out and back in (shell can't hot-reload on Wayland)."
echo "  • Then enable:  gnome-extensions enable $UUID"
echo
echo "Logs:  journalctl -f -o cat /usr/bin/gnome-shell | grep -i claude-usage"
