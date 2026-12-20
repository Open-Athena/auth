#!/bin/bash
# wrangler against the broker's own Cloudflare account: `account_id` in
# wrangler.toml, which this lets win over an ambient $CLOUDFLARE_ACCOUNT_ID
# (usually some other account's: the personal one, where watchy-www,
# mortgage-viz et al. live). Same convention as watchy/scripts/oa-wrangler.sh.
#
# Needs $CLOUDFLARE_ADMIN_TOKEN in the environment: a token for that account
# (this deployment's `.envrc`). Also the entrypoint for secrets:
# `scripts/oa-wrangler.sh secret put SESSION_SECRET`.
set -euo pipefail
: "${CLOUDFLARE_ADMIN_TOKEN:?set CLOUDFLARE_ADMIN_TOKEN (a token for the account_id in wrangler.toml)}"
export CLOUDFLARE_API_TOKEN="$CLOUDFLARE_ADMIN_TOKEN"
unset CLOUDFLARE_ACCOUNT_ID
cd "$(dirname "$0")/.."
exec npx wrangler "$@"
