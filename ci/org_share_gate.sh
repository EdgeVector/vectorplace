#!/usr/bin/env bash
# Org sharing product gate on a released LastDB (Tom, 2026-12-15).
# Expects LASTDB_* from app-lastdb-gates and PEOPLE_SOURCE from gates_prepare.sh.
set -euo pipefail

test -n "${PEOPLE_SOURCE:-}"
test -n "${LASTDB_BIN:-}"
test -n "${LASTDB_VERSION:-}"
test -x "$LASTDB_BIN/lastdb"

export PATH="$LASTDB_BIN:$PATH"
export PYTHONPYCACHEPREFIX="${RUNNER_TEMP}/pycache"
export XDG_STATE_HOME="${RUNNER_TEMP}/state"
mkdir -p -m 700 "$XDG_STATE_HOME"

unset GH_TOKEN GITHUB_TOKEN AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN \
  LASTDB_DEV_ENVIRONMENTS_JSON LASTDB_DEV_ENVIRONMENTS_FILE

{
  printf 'LastDB %s: `%s` (`%s`)\n\n' "$LASTDB_CHANNEL" "${LASTDB_TAG:-}" "$LASTDB_VERSION"
  printf 'LastDB source: `%s`\n\n' "${LASTDB_REVISION:-}"
  printf 'VectorPlace source: `%s`\n' "$GITHUB_SHA"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

python3 ci/vectorplace_org_share.py \
  --cli "$LASTDB_BIN/lastdb" \
  --people-source "$PEOPLE_SOURCE" \
  --version "$LASTDB_VERSION"