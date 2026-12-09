#!/usr/bin/env bash

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
PID_DIR="$ROOT_DIR/.pids"

stop_pid_file() {
  local name="$1"
  local pid_file="$PID_DIR/$name.pid"
  if [ -f "$pid_file" ]; then
    local pid
    pid=$(cat "$pid_file")
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      echo "Stopped $name (PID $pid)"
    fi
    rm -f "$pid_file"
  fi
}

stop_pid_file "backend"
stop_pid_file "frontend"

# Fallback: ensure ports 8000 and 5173 are freed
for port in 8000 5173; do
  pids=$(lsof -ti :"$port" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "$pids" | xargs kill 2>/dev/null || true
    echo "Freed port $port"
  fi
done

# Clear downloaded audio and separated stem jobs
if [ -d "$ROOT_DIR/backend/jobs" ]; then
  rm -rf "$ROOT_DIR/backend/jobs"/*
  echo "Cleared backend/jobs/."
fi

echo "All StemSplit servers stopped."
