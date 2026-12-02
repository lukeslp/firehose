#!/bin/bash

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_URL="http://127.0.0.1:${PORT:-3000}/api/trpc"
# Disable firehose collection and log it
LOG_FILE="$PROJECT_DIR/scripts/collection.log"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Disabling 24-hour collection..." >> "$LOG_FILE"

RESPONSE=$(curl -s -X POST "${API_URL}/firehose.disableCollection")
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Response: $RESPONSE" >> "$LOG_FILE"

# Get final stats
STATS=$(curl -s "${API_URL}/firehose.stats")
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Final stats: $STATS" >> "$LOG_FILE"

# Remove this cron job after execution
crontab -l 2>/dev/null | grep -v "disable-collection.sh" | crontab -
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Cron job removed" >> "$LOG_FILE"
