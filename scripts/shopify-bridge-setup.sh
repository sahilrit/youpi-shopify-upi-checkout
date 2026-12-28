#!/usr/bin/env bash
# Interactive helper: stores the two Shopify secrets in .env (never echoed), verifies the
# Shopify Admin API connection, and restarts the local YOUPI stack so the bridge picks them up.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE=.env
[ -f "$ENV_FILE" ] || cp .env.example "$ENV_FILE"

set_key() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "$ENV_FILE"; then
    # use python for a safe literal replacement (values may contain / or &)
    python3 - "$ENV_FILE" "$key" "$value" <<'PY'
import re,sys
p,k,v=sys.argv[1:4]
s=open(p).read()
s=re.sub(rf'^{re.escape(k)}=.*$', lambda m: f'{k}={v}', s, flags=re.M)
open(p,'w').write(s)
PY
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

echo "YOUPI PG ⇄ Shopify bridge setup"
echo "--------------------------------"
echo "1) Shopify admin → Settings → Notifications → Webhooks → Signing secret (eye icon, then copy)"
read -r -s -p "   Paste the webhook signing secret and press Enter: " WH; echo
echo "2) dev.shopify.com → your app → Settings → Credentials → Client secret (eye icon, then copy)"
read -r -s -p "   Paste the app Client secret and press Enter: " CS; echo

[ -n "$WH" ] && set_key SHOPIFY_WEBHOOK_SECRET "$WH"
[ -n "$CS" ] && set_key SHOPIFY_CLIENT_SECRET "$CS"
chmod 600 "$ENV_FILE"

echo
echo "Checking the Shopify connection..."
node apps/shopify-bridge/src/verify.js

echo
echo "Restarting the local YOUPI stack (payment API, checkout, bridge)..."
pkill -f "scripts/dev.js" 2>/dev/null || true
sleep 1
mkdir -p logs
nohup caffeinate -i npm run dev > logs/stack.log 2>&1 &
for i in $(seq 1 60); do
  curl -sf http://localhost:6200/health >/dev/null && curl -sf http://localhost:6100/health >/dev/null && break
  sleep 2
done
curl -s http://localhost:6200/health; echo
echo "Done. Stack log: logs/stack.log"
