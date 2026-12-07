#!/usr/bin/env bash
set -Eeuo pipefail

cd /app

mkdir -p "$(dirname "${DATABASE_PATH:-/app/data/malik_music.sqlite}")"

shutdown() {
  echo '[Malik Music] Shutting down processes...'

  [[ -n "${BOT_PID:-}" ]] && kill "$BOT_PID" 2>/dev/null || true
  [[ -n "${ASSISTANT_PID:-}" ]] && kill "$ASSISTANT_PID" 2>/dev/null || true

  [[ -n "${BOT_PID:-}" ]] && wait "$BOT_PID" 2>/dev/null || true
  [[ -n "${ASSISTANT_PID:-}" ]] && wait "$ASSISTANT_PID" 2>/dev/null || true
}

trap shutdown SIGTERM SIGINT

echo '[Malik Music] Starting Telethon voice assistant...'
python3 assistant.py &
ASSISTANT_PID=$!

echo '[Malik Music] Starting Telegram bot...'
node index.js &
BOT_PID=$!

set +e
wait -n "$BOT_PID" "$ASSISTANT_PID"
STATUS=$?
set -e

shutdown
exit "$STATUS"