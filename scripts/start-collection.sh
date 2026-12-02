#!/bin/bash

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_URL="http://127.0.0.1:${PORT:-3000}/api/trpc"
#
# Start Bluesky firehose collection window
# Part of stratified sampling system for corpus linguistics research
#
# Usage: ./start-collection.sh [window]
# Windows: 02:00, 08:00, 13:00, 19:00 (auto-detected if not specified)
#

set -e

# Determine collection window based on the local clock
HOUR=$(date +%H)
case "$HOUR" in
  02) WINDOW="02:00" ;;
  08) WINDOW="08:00" ;;
  13) WINDOW="13:00" ;;
  19) WINDOW="19:00" ;;
  *)
    # Allow manual override
    if [ -n "$1" ]; then
      WINDOW="$1"
    else
      echo "[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: Not a scheduled collection window (hour=$HOUR)"
      echo "Scheduled windows: 02:00, 08:00, 13:00, 19:00 (local time)"
      exit 1
    fi
    ;;
esac

# Check if firehose service is running
if ! curl -fsS "${API_URL}/firehose.stats" > /dev/null; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: Firehose service not running"
  echo "Start the main service first: pnpm start"
  exit 1
fi

# Enable collection via API
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting collection window: $WINDOW"

RESPONSE=$(curl -s -X POST "${API_URL}/firehose.enableCollection" \
  -H "Content-Type: application/json" \
  -d '{"json":{"window":"'"$WINDOW"'"}}' 2>&1)

if echo "$RESPONSE" | grep -q "success"; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✓ Collection enabled for window $WINDOW"
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Filters: English only, original posts, 10-500 words, minimal URLs/mentions"
  
  # Log to collection manifest
  MANIFEST="$PROJECT_DIR/collection-manifest.log"
  echo "$(date '+%Y-%m-%d %H:%M:%S'),window_start,$WINDOW" >> "$MANIFEST"
  
  exit 0
else
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: Failed to enable collection"
  echo "Response: $RESPONSE"
  exit 1
fi

