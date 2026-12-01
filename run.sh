#!/bin/bash

set -euo pipefail
cd "$(dirname "$0")"

voting_python=${VOTING_PYTHON:-}
if [ -z "$voting_python" ]; then
  voting_python=.venv/bin/python
  if [ ! -x "$voting_python" ]; then
    uv venv -p 3.12 .venv
  fi
  uv pip install --python "$voting_python" -r requirements.txt
elif [[ "$voting_python" != /* || ! -x "$voting_python" ]]; then
  echo "VOTING_PYTHON must point to an absolute executable Python path." >&2
  exit 2
fi

# HTTP acts as the local owner; remote peers use the tagged Syft RPC routes.
# Request paths can contain private election and ballot identifiers. Keep the
# server's error log, but do not write per-request URLs to the app log.
exec "$voting_python" -m uvicorn app:app --host 127.0.0.1 --port "${SYFTBOX_ASSIGNED_PORT:-8080}" --workers 1 --no-access-log
