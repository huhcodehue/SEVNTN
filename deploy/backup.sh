#!/usr/bin/env bash
# Daily copy of the data file (accounts, encrypted cookies, history). Cron example (as root):
#   0 3 * * * /opt/bluebee/deploy/backup.sh
# Also download a copy to another place now and then: a backup on the same server won't help if the server is lost.
set -euo pipefail
SRC=/var/lib/bluebee/data.json
DEST=/var/backups/bluebee
[ -f "$SRC" ] || exit 0
mkdir -p "$DEST"
cp "$SRC" "$DEST/data-$(date +%Y%m%d-%H%M).json"
chmod 600 "$DEST"/data-*.json
find "$DEST" -name 'data-*.json' -mtime +14 -delete
