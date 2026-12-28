# Deploying to a VPS (Hetzner / any Ubuntu 24.04 box)

1. Create the server with your SSH public key (`~/.ssh/id_ed25519.pub` by default; pass another key path as the 2nd argument of `push.sh`).
2. `scp scripts/deploy/server-setup.sh root@<ip>:/root/ && ssh root@<ip> bash /root/server-setup.sh`
3. First deploy: `WITH_DATA=1 scripts/deploy/push.sh <ip>` copies code, data and .env. Later redeploys: `scripts/deploy/push.sh <ip>` (code only; the server keeps its own databases). Manual equivalent:
   `rsync -az --delete --exclude node_modules --exclude .git --exclude logs ./ root@<ip>:/opt/youpi/`
   `ssh root@<ip> 'chown -R youpi:youpi /opt/youpi && su - youpi -c "cd /opt/youpi && npm ci --omit=dev"'`
4. Cloudflare tunnel (named, permanent): create it once with `cloudflared tunnel create youpi-gateway`,
   route `pay.<domain>` -> `http://localhost:7000` and `upi.<domain>` -> `http://localhost:6200`, then
   install it on the server with `cloudflared service install <token>`.
5. Edit `/opt/youpi/.env`: BASE_CHECKOUT_URL / CHECKOUT_PUBLIC_URL = https://pay.<domain>,
   SHOPIFY_BRIDGE_PUBLIC_URL = https://upi.<domain>, YOUPI_ALLOWED_RETURN_ORIGINS += https://upi.<domain>,
   remove NODE_ENV=test / YOUPI_EXPOSE_DEV_OTP / YOUPI_ALLOW_PRIVATE_WEBHOOKS.
6. `systemctl start youpi` then check `https://upi.<domain>/health` and `https://pay.<domain>/health`.
7. Re-point Shopify: `node scripts/shopify-theme-install.js` (snippet), the webhook URL, and the manual
   method's payment instructions.
