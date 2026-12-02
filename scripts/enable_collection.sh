#!/bin/bash

API_URL="http://127.0.0.1:${PORT:-3000}/api/trpc"
# Enable firehose collection with state persistence
WINDOW="${1:-24hr-$(date +%Y-%m-%d)}"
curl -s -X POST "${API_URL}/firehose.enableCollection" \
  -H "Content-Type: application/json" \
  -d "{\"json\":{\"window\":\"$WINDOW\"}}"
echo ""
echo "[$(date)] Collection enabled: $WINDOW"
