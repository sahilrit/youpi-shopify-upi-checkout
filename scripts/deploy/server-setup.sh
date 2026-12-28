#!/usr/bin/env bash
# One-shot provisioning for a fresh Ubuntu 24.04 VPS running the YOUPI gateway + Shopify bridge.
# Run as root:  bash server-setup.sh
# Idempotent: safe to re-run.
set -euo pipefail

APP_USER=youpi
APP_DIR=/opt/youpi
NODE_MAJOR=24

echo "== 1/6 system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg ufw rsync unattended-upgrades >/dev/null

echo "== 2/6 Node.js ${NODE_MAJOR}"
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt "$NODE_MAJOR" ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
node -v

echo "== 3/6 cloudflared"
if ! command -v cloudflared >/dev/null; then
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq && apt-get install -y -qq cloudflared >/dev/null
fi
cloudflared --version

echo "== 4/6 app user + firewall"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$APP_USER"
mkdir -p "$APP_DIR" && chown "$APP_USER:$APP_USER" "$APP_DIR"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw --force enable >/dev/null
# Nothing else is exposed: all public traffic enters through the Cloudflare tunnel.

echo "== 5/6 systemd service for the gateway"
cat > /etc/systemd/system/youpi.service <<UNIT
[Unit]
Description=YOUPI PG gateway + Shopify bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=YOUPI_MODE=production
Environment=YOUPI_BIND_HOST=127.0.0.1
ExecStart=/usr/bin/node scripts/start.js
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable youpi >/dev/null

echo "== 6/6 nightly SQLite backup"
cat > /etc/cron.daily/youpi-backup <<'CRON'
#!/usr/bin/env bash
set -e
d=/opt/youpi/data; b=/opt/youpi-backups; mkdir -p "$b"
ts=$(date +%Y%m%d)
for f in youpi_pg.sqlite shopify_bridge.sqlite; do
  [ -f "$d/$f" ] && sqlite3 "$d/$f" ".backup '$b/${f%.sqlite}-$ts.sqlite'" 2>/dev/null || cp "$d/$f" "$b/${f%.sqlite}-$ts.sqlite"
done
find "$b" -type f -mtime +30 -delete
CRON
chmod +x /etc/cron.daily/youpi-backup
apt-get install -y -qq sqlite3 >/dev/null

echo
echo "Server ready. Next: rsync the repo to ${APP_DIR}, install deps as ${APP_USER}, add the tunnel, then: systemctl start youpi"
