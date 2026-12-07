#!/usr/bin/env bash
set -e

echo "[Malik Music] Starting assistant..."

python3 assistant.py &
ASSISTANT_PID=$!

echo "[Malik Music] Starting Telegram bot..."

node index.js &
BOT_PID=$!

shutdown() {
    echo "[Malik Music] Shutting down..."
    kill "$BOT_PID" "$ASSISTANT_PID" 2>/dev/null || true
    wait "$BOT_PID" "$ASSISTANT_PID" 2>/dev/null || true
}

trap shutdown SIGTERM SIGINT

wait -n "$BOT_PID" "$ASSISTANT_PID"
STATUS=$?

shutdown
exit "$STATUS"
