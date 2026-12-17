#!/usr/bin/env bash
# Org-share gate setup: dependencies and People from the App Registry (Tom, 2026-12-15).
# Expects LASTDB_BIN from app-lastdb-gates. Writes PEOPLE_SOURCE to GITHUB_ENV.
set -euo pipefail

test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
test -n "${LASTDB_BIN:-}"
test -x "$LASTDB_BIN/lastdb"

for attempt in 1 2 3; do
  bun install --frozen-lockfile && break
  test "$attempt" -lt 3 || exit 1
done

# Pinned app-dependency helper with support for the App API 6 registry.
GITHUB_ACTIONS_SHA=184ba48255da2cb6bd9276a2eb0467eee38ecda6
actions_root="$RUNNER_TEMP/ev-github"
rm -rf "$actions_root"
git init "$actions_root"
git -C "$actions_root" remote add origin https://github.com/EdgeVector/.github.git
git -C "$actions_root" fetch --depth 1 origin "$GITHUB_ACTIONS_SHA"
git -C "$actions_root" checkout -q FETCH_HEAD
test "$(git -C "$actions_root" rev-parse HEAD)" = "$GITHUB_ACTIONS_SHA"

bash "$actions_root/lastdb_contract/install.sh"

contract_venv="${RUNNER_TEMP}/lastdb-contract-venv"
py="$contract_venv/bin/python3"
test -x "$py"
export PATH="$contract_venv/bin:$PATH"

people_path="$RUNNER_TEMP/people-source"
rm -rf "$people_path"
case "$LASTDB_CHANNEL" in
  nightly) registry_channel=next ;;
  stable) registry_channel=stable ;;
  *) echo "Unknown LastDB channel: $LASTDB_CHANNEL" >&2; exit 1 ;;
esac
"$py" "$actions_root/app-dependency/fetch.py" \
  --app-id people \
  --path "$people_path" \
  --manifest lastdb-app.json \
  --channel "$registry_channel" \
  --api-version "$(jq -er '.app_api_version' lastdb-app.json)"

test -f "$people_path/client/dev-org.json"
test -f "$people_path/client/dev_org.py"
# Build the CLI beside its client in this one verified release.
(cd "$people_path" && bash scripts/registry-prepare.sh)
test -x "$people_path/dist/people"
printf 'PEOPLE_SOURCE=%s\n' "$people_path" >> "$GITHUB_ENV"
