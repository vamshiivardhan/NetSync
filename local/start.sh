#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -d local/.venv ]]; then
  python3 -m venv local/.venv
fi
local/.venv/bin/python -m pip install fastapi uvicorn requests python-dotenv
export NETSYNC_MODE=local
# Uvicorn loads .env as data and preserves variables already in the environment.
options=()
if [[ -f .env ]]; then
  options+=(--env-file .env)
fi
exec local/.venv/bin/python -m uvicorn cloud.server:app --host 127.0.0.1 --port 5001 ${options[@]+"${options[@]}"}
