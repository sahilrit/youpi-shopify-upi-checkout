#!/usr/bin/env bash
# Deploy (or redeploy) the gateway + bridge from this machine to the VPS over SSH.
#   scripts/deploy/push.sh <server-ip> [ssh-key] [tunnel-dir]
# tunnel-dir must contain config.yml + credentials.json for the named Cloudflare tunnel.
set -euo pipefail
IP="${1:?server ip}"; KEY="${2:-$HOME/.ssh/id_ed25519}"; TUNNEL_DIR="${3:-}"
# Pass WITH_DATA=1 only for the FIRST deploy. Redeploys must never overwrite the server's live
# SQLite databases: the gateway is the source of truth once it runs there.
WITH_DATA="${WITH_DATA:-0}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 root@$IP"

echo "== provisioning (idempotent)"
scp -i "$KEY" -o StrictHostKeyChecking=accept-new "$REPO/scripts/deploy/server-setup.sh" root@$IP:/root/server-setup.sh
$SSH 'bash /root/server-setup.sh' | tail -3

echo "== syncing code (+ data only when WITH_DATA=1)"
DATA_EXCLUDES=(--exclude 'data/')
if [ "$WITH_DATA" = "1" ]; then
  # Fold the write-ahead log into the main files first so the copy is self-consistent.
  node -e "const {DatabaseSync}=require('node:sqlite'); for (const f of ['$REPO/data/youpi_pg.sqlite','$REPO/data/shopify_bridge.sqlite']) { try { const db=new DatabaseSync(f); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch (e) {} }"
  $SSH 'systemctl stop youpi 2>/dev/null || true'
  DATA_EXCLUDES=(--exclude 'data/*.sqlite-shm' --exclude 'data/*.sqlite-wal')
fi
rsync -az --delete -e "ssh -i $KEY" \
  --exclude node_modules --exclude .git --exclude logs --exclude '.env.local' "${DATA_EXCLUDES[@]}" \
  "$REPO/" root@$IP:/opt/youpi/
if [ "$WITH_DATA" = "1" ]; then $SSH 'rm -f /opt/youpi/data/*.sqlite-wal /opt/youpi/data/*.sqlite-shm'; fi
if [ -f "$REPO/.env.server" ]; then
  scp -i "$KEY" "$REPO/.env.server" root@$IP:/opt/youpi/.env
fi
$SSH 'chown -R youpi:youpi /opt/youpi && chmod 600 /opt/youpi/.env && su - youpi -c "cd /opt/youpi && npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1 && echo deps-ok"'

if [ -n "$TUNNEL_DIR" ]; then
  echo "== installing Cloudflare tunnel"
  $SSH 'mkdir -p /etc/cloudflared'
  scp -i "$KEY" "$TUNNEL_DIR/config.yml" root@$IP:/etc/cloudflared/config.yml
  scp -i "$KEY" "$TUNNEL_DIR/credentials.json" root@$IP:/etc/cloudflared/credentials.json
  $SSH 'chmod 600 /etc/cloudflared/credentials.json; (cloudflared service install >/dev/null 2>&1 || true); systemctl enable cloudflared >/dev/null 2>&1 || true; systemctl restart cloudflared; sleep 3; systemctl is-active cloudflared'
fi

echo "== starting gateway"
$SSH 'systemctl restart youpi; for i in $(seq 1 45); do curl -sf http://127.0.0.1:6200/health >/dev/null && curl -sf http://127.0.0.1:6100/health >/dev/null && curl -sf http://127.0.0.1:7000/health >/dev/null && break; sleep 2; done; systemctl is-active youpi; curl -s http://127.0.0.1:6200/health | cut -c1-90; echo'
echo "== done"
