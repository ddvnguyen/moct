#!/usr/bin/env bash
# Fail-soft Infisical runtime secret fetch for all-mcp-gateway (M-1305).
# Reads Universal Auth identity + path from /etc/all-mcp/infisical.env (0600 root:root).
# Writes STITCH_API_KEY to /run/all-mcp/runtime.env (tmpfs, 0600 root:root).
# Exits 0 on missing config or vault error so other upstreams stay up.
set -euo pipefail

CFG=/etc/all-mcp/infisical.env
OUT=/run/all-mcp/runtime.env

if [[ ! -r "$CFG" ]]; then
  exit 0
fi

# shellcheck disable=SC1090
set -a
source "$CFG"
set +a

: "${INFISICAL_URL:=http://10.10.10.20}"
: "${INFISICAL_ENV:=prod}"
: "${INFISICAL_SECRET_PATH:=/}"

if [[ -z "${INFISICAL_CLIENT_ID:-}" || -z "${INFISICAL_CLIENT_SECRET:-}" || -z "${INFISICAL_PROJECT_ID:-}" ]]; then
  echo "all-mcp-fetch-secrets: incomplete infisical.env; skipping fetch" >&2
  exit 0
fi

# Credentials go to curl on stdin: argv is readable by every local user via /proc.
umask 077
mkdir -p /run/all-mcp

TOKEN=$(python3 -c 'import json,os; print(json.dumps({"clientId": os.environ["INFISICAL_CLIENT_ID"], "clientSecret": os.environ["INFISICAL_CLIENT_SECRET"]}))' \
  | curl -fsS -m 8 -X POST "${INFISICAL_URL%/}/api/v1/auth/universal-auth/login" \
      -H "Content-Type: application/json" --data-binary @- \
  | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"accessToken\",\"\"))") || {
  echo "all-mcp-fetch-secrets: login failed; continuing without Stitch secret" >&2
  exit 0
}

if [[ -z "$TOKEN" ]]; then
  echo "all-mcp-fetch-secrets: empty accessToken; continuing without Stitch secret" >&2
  exit 0
fi

URL="$(python3 -c "import os,urllib.parse; base=os.environ[\"INFISICAL_URL\"].rstrip(\"/\"); q=urllib.parse.urlencode({\"workspaceId\": os.environ[\"INFISICAL_PROJECT_ID\"], \"environment\": os.environ[\"INFISICAL_ENV\"], \"secretPath\": os.environ[\"INFISICAL_SECRET_PATH\"]}); print(f\"{base}/api/v3/secrets/raw/STITCH_API_KEY?{q}\")")"

VAL=$(printf 'Authorization: Bearer %s\n' "$TOKEN" \
  | curl -fsS -m 8 -H @- "$URL" \
  | python3 -c "import json,sys; print((json.load(sys.stdin).get(\"secret\",{})).get(\"secretValue\",\"\"))") || {
  echo "all-mcp-fetch-secrets: secret fetch failed; continuing without Stitch secret" >&2
  exit 0
}

if [[ -z "$VAL" ]]; then
  echo "all-mcp-fetch-secrets: STITCH_API_KEY empty; skipping" >&2
  exit 0
fi

TMP="${OUT}.tmp"
printf "STITCH_API_KEY=%s\n" "$VAL" > "$TMP"
chmod 0600 "$TMP"
mv "$TMP" "$OUT"
echo "all-mcp-fetch-secrets: wrote STITCH_API_KEY to $OUT"
