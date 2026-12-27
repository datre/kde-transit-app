#!/usr/bin/env bash
# Update the Transit Board Plasma widget from this source directory and restart plasmashell.
# Usage: ./update.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLASMOID_ID="org.example.transitboard"

echo "==> Upgrading $PLASMOID_ID from $SCRIPT_DIR"
kpackagetool6 --type Plasma/Applet --upgrade "$SCRIPT_DIR"

echo "==> Restarting plasmashell to pick up changes"
# Replace the running shell; it comes back automatically.
kquitapp6 plasmashell && sleep 2
kstart plasmashell >/dev/null 2>&1 &

echo "==> Done. The widget should refresh within a few seconds."
