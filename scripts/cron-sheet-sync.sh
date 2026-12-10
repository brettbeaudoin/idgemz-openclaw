#!/bin/bash
# Direct cron: Sheet Sync — Postgres → Google Sheet (hourly, 12 min after Amazon sync)
set -euo pipefail
source /Users/bbeaudoin/clawd/idgemz-openclaw/scripts/cron-env.sh
cd /Users/bbeaudoin/clawd/idgemz-openclaw
LOG="/tmp/cron-sheet-sync.log"
DISABLE_FILE="${IDGEMZ_MAC_SHEET_SYNC_DISABLED_FILE:-/Users/bbeaudoin/Library/Application Support/IDGemz/disable-mac-sheet-sync}"
if [ -f "$DISABLE_FILE" ]; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) Sheet sync disabled; Edgar is the scheduled writer" >> "$LOG"
  exit 0
fi
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) Starting sheet sync" >> "$LOG"
if /opt/homebrew/bin/node postgres-sheet-orders-sync.js >> "$LOG" 2>&1; then
  EXIT=0
else
  EXIT=$?
fi
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) Finished (exit $EXIT)" >> "$LOG"
tail -500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit $EXIT
