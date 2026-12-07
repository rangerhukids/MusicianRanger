#!/usr/bin/env bash
set -Eeuo pipefail

echo "🚀 Starting Malik Music..."

python3 assistant.py &
ASSISTANT_PID=$!

node index.js &
BOT_PID=$!

cleanup() {
    echo "🛑 Stopping Malik Music..."
    kill "$ASSISTANT_PID" "$BOT_PID" 2>/dev/null || true
}

trap cleanup SIGINT SIGTERM EXIT

wait -n "$ASSISTANT_PID" "$BOT_PID"