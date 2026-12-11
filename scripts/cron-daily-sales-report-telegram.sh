#!/bin/bash
set -euo pipefail

cd /Users/bbeaudoin/clawd/idgemz-openclaw
source /Users/bbeaudoin/clawd/idgemz-openclaw/scripts/cron-env.sh

mkdir -p /Users/bbeaudoin/clawd/idgemz-openclaw/logs
exec >> /Users/bbeaudoin/clawd/idgemz-openclaw/logs/daily-sales-report-telegram.log 2>&1

MAC_REPORT_SENDERS_DISABLED_FILE="/Users/bbeaudoin/Library/Application Support/IDGemz/disable-mac-report-senders"
if [[ -f "$MAC_REPORT_SENDERS_DISABLED_FILE" ]]; then
  echo "[$(date +%Y-%m-%dT%H:%M:%S%z)] daily sales sender disabled; Edgar is the scheduled report sender"
  exit 0
fi

echo "[$(date +%Y-%m-%dT%H:%M:%S%z)] starting daily sales report telegram"
if node send-daily-sales-report-telegram.js; then
  EXIT=0
else
  EXIT=$?
fi
echo "[$(date +%Y-%m-%dT%H:%M:%S%z)] finished daily sales report telegram (exit $EXIT)"
exit $EXIT
