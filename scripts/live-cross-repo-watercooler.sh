#!/usr/bin/env bash
# Live cross-repo watercooler smoke (G19).
#
# Without environment overrides this provisions the same isolated live staging
# server as scripts/verify-watercooler-staging.ts: real git repos, real HTTP,
# embedded search, and the wired agent recall path. To verify an already
# deployed staging instance instead, set:
#
#   REMNIC_WATERCOOLER_STAGING_URL          HTTPS base URL (loopback HTTP is allowed)
#   REMNIC_WATERCOOLER_STAGING_TOKEN        bearer token
#   REMNIC_WATERCOOLER_STAGING_HOME_NAMESPACE  namespace the agent recall treats as home
#
# WATERCOOLER_STAGING_URL / WATERCOOLER_STAGING_TOKEN /
# WATERCOOLER_STAGING_HOME_NAMESPACE are accepted as fallbacks for local use.
# The token is passed through the child environment, not argv, and is never written
# to the report, receipt, or log by this wrapper.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--conditions=remnic-source"

report_path="${WATERCOOLER_REPORT_PATH:-docs/verification/g19-fuzzy-recall-latency.json}"
receipt_path="${WATERCOOLER_RECEIPT_PATH:-docs/verification/live-cross-repo-watercooler-receipt.json}"
mkdir -p "$(dirname "$report_path")" "$(dirname "$receipt_path")"

args=(--report "$report_path")
staging_url="${REMNIC_WATERCOOLER_STAGING_URL:-${WATERCOOLER_STAGING_URL:-}}"
staging_token="${REMNIC_WATERCOOLER_STAGING_TOKEN:-${WATERCOOLER_STAGING_TOKEN:-}}"
home_namespace="${REMNIC_WATERCOOLER_STAGING_HOME_NAMESPACE:-${WATERCOOLER_STAGING_HOME_NAMESPACE:-}}"
if [[ -n "$staging_url" ]]; then
  if [[ -z "$staging_token" || -z "$home_namespace" ]]; then
    echo "live-cross-repo-watercooler: deployed staging needs REMNIC_WATERCOOLER_STAGING_TOKEN and REMNIC_WATERCOOLER_STAGING_HOME_NAMESPACE" >&2
    exit 2
  fi
  args+=(--url "$staging_url" --home-namespace "$home_namespace")
elif [[ -n "$staging_token" || -n "$home_namespace" ]]; then
  echo "live-cross-repo-watercooler: a staging token or home namespace without REMNIC_WATERCOOLER_STAGING_URL is not a valid target" >&2
  exit 2
fi

# The harness exits nonzero before this line when any staging check fails. The
# receipt builder then re-asserts the three done-criteria against the machine
# report, so a verbose PASS cannot hide a missing cross-scope or dead-end record.
# Invoke tsx directly: `pnpm run` echoes its expanded command line, which would
# expose a bearer token if one were passed as an argument.
if [[ -n "$staging_url" ]]; then
  REMNIC_WATERCOOLER_STAGING_TOKEN="$staging_token" pnpm exec tsx scripts/verify-watercooler-staging.ts "${args[@]}"
else
  pnpm exec tsx scripts/verify-watercooler-staging.ts "${args[@]}"
fi
node scripts/live-cross-repo-watercooler-receipt.mjs "$report_path" "$receipt_path"
