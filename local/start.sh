#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -d local/.venv ]]; then
  python3 -m venv local/.venv
fi
packages=(fastapi uvicorn requests python-dotenv)
if [[ ${1:-} == --all-local ]]; then
  packages+=(libtorrent)
fi
local/.venv/bin/python -m pip install "${packages[@]}"
export NETSYNC_MODE=local
# Uvicorn loads .env as data and preserves variables already in the environment.
options=()
if [[ -f .env ]]; then
  options+=(--env-file .env)
fi
if [[ ${1:-} == --all-local ]]; then
  export NETSYNC_LOOPBACK_WORKER=1
  export no_proxy="127.0.0.1,localhost,${no_proxy:-${NO_PROXY:-}}"
  NETSYNC_API_TOKEN=$(local/.venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(32))')
  export NETSYNC_API_TOKEN
  NETSYNC_MODE=worker NETSYNC_AUTO_SLEEP=0 local/.venv/bin/python -m uvicorn cloud.server:app \
    --host 127.0.0.1 --port 5002 ${options[@]+"${options[@]}"} &
  worker_pid=$!
  dashboard_pid=
  cleanup() {
    kill "$worker_pid" ${dashboard_pid:+"$dashboard_pid"} 2>/dev/null || true
    wait || true
  }
  trap cleanup EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
  local/.venv/bin/python -m uvicorn cloud.server:app --host 127.0.0.1 --port 5001 ${options[@]+"${options[@]}"} &
  dashboard_pid=$!
  while kill -0 "$worker_pid" 2>/dev/null && kill -0 "$dashboard_pid" 2>/dev/null; do sleep 1; done
  if kill -0 "$worker_pid" 2>/dev/null; then wait "$dashboard_pid"; else wait "$worker_pid"; fi
  exit
fi
exec local/.venv/bin/python -m uvicorn cloud.server:app --host 127.0.0.1 --port 5001 ${options[@]+"${options[@]}"}
