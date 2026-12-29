# Set this up for your own Shopify store (pay-first UPI checkout)

This repository is a self-hosted UPI payment flow for Shopify, built on YouPI-PG. It replaces the
store's checkout with a one-page form (phone, name, PIN-autofilled address) and a UPI payment page,
creates the Shopify order only after the customer pays (or enters their UPI transaction ID), and
confirms payments automatically from your bank's credit SMS. No payment aggregator, no fees per order.

The whole thing can be set up with Claude Code in an afternoon. Section 7 has a prompt you can paste.

## 1. What you need before you start

| Item | Notes |
| :-- | :-- |
| A Shopify store | Any plan. The store must sell in INR. |
| A UPI ID that receives money into a bank account that sends credit SMS | A personal UPI ID works (customers scan a QR or pay to the ID). A bank-issued or business merchant ID is better: payer apps then also allow one-tap app buttons. |
| A domain on Cloudflare (DNS) | Two subdomains are created: `pay.<domain>` (payment page) and `upi.<domain>` (checkout + bridge). Cloudflare Tunnel exposes the server, no open ports needed. |
| A small Linux VPS (Ubuntu 24.04, 1 vCPU / 2 GB is plenty) | Hostinger, DigitalOcean, Hetzner, anything with root SSH. |
| A phone that receives the bank's credit SMS | Android: install the observer APK (see `docs/OBSERVERS_SETUP.md`). iPhone: an iOS Shortcuts automation forwards the SMS (section 5). |
| Node.js 24 on your computer | Used to run the install scripts and tests. |
| Optional: Meta Pixel id | Fires PageView, ViewContent, AddToCart, InitiateCheckout, AddPaymentInfo and Purchase. |

## 2. How the pieces fit

```
Shopify store theme ──(Buy now / Checkout buttons)──▶ upi.<domain>/checkout/start   (apps/shopify-bridge, port 6200)
                                                           │ one-page form, Shopify draft order
                                                           ▼
                                                   pay.<domain>/checkout/<id>       (apps/checkout-portal, port 7000)
                                                           │ QR / copy UPI ID / app buttons
   bank credit SMS ──▶ phone ──▶ upi.<domain>/ios/sms ──▶ payment-api (port 6100) ──▶ matches amount ──▶ webhook
                                                           │
                                                           ▼
                                   Shopify order created (Paid), customer sees Shopify's thank-you page
```

Important behaviours you should know:

- **Several customers can pay at once.** Each live payment gets a unique amount (₹599.00, ₹599.01, …)
  so the bank SMS identifies exactly one customer. `PAYMENT_MAX_CONCURRENT_SLOTS` sets the limit.
- **If no SMS arrives**, the customer is asked for their UPI transaction ID 10 seconds after pressing
  "Payment Done" (and on expiry). Entering it creates the order as **Payment pending**, tagged
  `utr-unverified` and `youpi-needs-review`, so you verify it against your bank before fulfilling. A
  later SMS flips it to Paid automatically.
- **One-tap app buttons (GPay / PhonePe / Paytm) only work with a verified merchant UPI ID.** NPCI rules
  make payer apps refuse amount-prefilled links to personal IDs; scanning a QR or paying to the ID
  works everywhere. CRED opens directly. The page adapts automatically.
- Instagram's and Facebook's in-app browsers block downloads and app links; the payment page shows an
  "Open in Chrome" escape and a "Copy UPI ID" option for them.

## 3. Install on the server

```bash
git clone <this repo> && cd <repo>
npm ci
cp .env.example .env            # fill it in with the values below
```

Provision the VPS and deploy (both scripts are idempotent):

```bash
scp scripts/deploy/server-setup.sh root@<ip>:/root/ && ssh root@<ip> bash /root/server-setup.sh
cp .env .env.server             # the production env; push.sh copies it to /opt/youpi/.env
WITH_DATA=1 scripts/deploy/push.sh <ip> ~/.ssh/id_ed25519       # FIRST deploy only
scripts/deploy/push.sh <ip> ~/.ssh/id_ed25519                   # every later deploy (code only)
```

No Cloudflare? `CLOUDFLARE_DOMAIN` is just the bare domain name: any DNS provider works. Point A records
for `pay.<domain>` and `upi.<domain>` at the server and terminate TLS with nginx + certbot instead of a tunnel
(`proxy_pass http://127.0.0.1:7000` and `:6200`, `proxy_buffering off`, long `proxy_read_timeout`). On a shared
server that already runs other Node apps, skip `server-setup.sh` (it enables ufw and installs Node system-wide):
unpack Node 24 into `/opt/node24` and point the systemd unit's `ExecStart` at `/opt/node24/bin/node`.

Cloudflare Tunnel (once): `cloudflared tunnel create youpi-gateway`, route `pay.<domain>` →
`http://localhost:7000`, `upi.<domain>` → `http://localhost:6200`, `pay-api.<domain>` →
`http://localhost:6100`, then pass the tunnel's config directory as the 3rd argument of `push.sh` so it
is installed as a service on the server. `scripts/deploy/README.md` has the details.

Minimum `.env` values (everything else can stay at the example defaults):

```
YOUPI_MODE=production
CLOUDFLARE_DOMAIN=<domain>               DEPLOYMENT_PREFIX=pay
BASE_CHECKOUT_URL=https://pay.<domain>   CHECKOUT_PUBLIC_URL=https://pay.<domain>
SHOPIFY_BRIDGE_PUBLIC_URL=https://upi.<domain>
YOUPI_ALLOWED_RETURN_ORIGINS=https://<store>.myshopify.com,https://upi.<domain>
DEFAULT_APP_NAME=<your brand>            SHOPIFY_BRAND_LOGO_URL=<logo png url>
SHOPIFY_FREE_SHIPPING=true|false         SHOPIFY_CHECKOUT_TRUST_LINE=Free shipping · 7-day returns
SHOPIFY_SHOP_DOMAIN=<store>.myshopify.com
SHOPIFY_CLIENT_ID=… SHOPIFY_CLIENT_SECRET=…       (section 4)
SHOPIFY_WEBHOOK_SECRET=…                         (section 4)
YOUPI_MERCHANT_ID=… YOUPI_MERCHANT_API_KEY=… YOUPI_WEBHOOK_SECRET=…   (section 5)
IOS_RELAY_SECRET=<32 random chars>               (iPhone relay, section 5)
PAYMENT_MAX_CONCURRENT_SLOTS=20
META_PIXEL_ID=<optional>
```

## 4. Shopify side

1. **Dev Dashboard app** (dev.shopify.com → Apps → Create): scopes `read_orders`, `write_orders`,
   `read_draft_orders`, `write_draft_orders`, `read_products`, `read_themes`, `write_themes`; declare
   *Protected customer data access* (Level 1 + name, email, phone, address). Install it on the store and
   put its client id / secret in `.env` (the bridge mints tokens with the client-credentials grant).
2. **Webhook** (Settings → Notifications → Webhooks): `orders/create` → `https://upi.<domain>/shopify/webhook`,
   copy the signing secret to `SHOPIFY_WEBHOOK_SECRET`.
3. **Manual payment method** named "UPI" (Settings → Payments) as a fallback for anyone who reaches the
   native checkout.
4. **Theme snippet**: `node scripts/shopify-theme-install.js --theme <theme gid>` installs
   `snippets/youpi-pay-first.liquid` right after `<body>`; it reroutes Checkout and Buy-now buttons to the
   bridge and installs the Meta pixel. Re-run after any theme change; `--uninstall` removes it.

Full reference: `docs/SHOPIFY_INTEGRATION.md`.

## 5. Gateway side (UPI ID, merchant key, SMS observer)

The admin API token lives on the server in `data/.secrets/admin_api_token`. From the server:

```bash
T=$(cat /opt/youpi/data/.secrets/admin_api_token); H="Authorization: Bearer $T"
# merchant id + key (put them in .env as YOUPI_MERCHANT_ID / YOUPI_MERCHANT_API_KEY)
curl -s -H "$H" http://127.0.0.1:6100/api/v1/admin/merchants
curl -s -X POST -H "$H" -H 'Content-Type: application/json' -d '{"merchantId":"<id>"}' http://127.0.0.1:6100/api/v1/admin/merchant-key/rotate
# your receiving UPI ID
curl -s -X POST -H "$H" -H 'Content-Type: application/json' -d '{"upiId":"you@bank","payeeName":"Your Brand","isActive":false}' http://127.0.0.1:6100/api/v1/admin/upi-accounts
curl -s -X POST -H "$H" http://127.0.0.1:6100/api/v1/admin/upi-accounts/<account id>/activate
```

The merchant's webhook must point at the bridge and share the secret you put in `YOUPI_WEBHOOK_SECRET`:

```bash
curl -s -X POST -H "$H" -H 'Content-Type: application/json' \
  -d '{"merchantId":"<id>","businessName":"Your Brand","webhookUrl":"https://upi.<domain>/youpi/webhook","webhookSecret":"<YOUPI_WEBHOOK_SECRET>"}' \
  http://127.0.0.1:6100/api/v1/admin/merchant-settings
```

**Order matters:** saving `webhookSecret` through merchant-settings resets the merchant API key (legacy
behaviour of the merchant repository), so run the `merchant-key/rotate` call *after* merchant-settings,
or rotate again afterwards, and put the returned `merchantKey` in `YOUPI_MERCHANT_API_KEY`. The `merchantKey`
echoed by merchant-settings itself can be stale. Setting `DEFAULT_APP_NAME` before the first boot matters
too: the first start copies it into the merchant branding (`appName`, trust badge, footer); change it later
with `{"merchantId":"<id>","branding":{"appName":"…","trustBadgeText":"…","footerGuarantee":"…"}}`.

(The same settings are editable in Merchant Admin on port 6001, reachable with `ssh -L 6001:127.0.0.1:6001`.)

**SMS observer.** The gateway refuses new payments until an observer is paired and heartbeating.

- Android phone: install the APK from `apps/android-observer-app` and enrol it (`docs/OBSERVERS_SETUP.md`).
- iPhone: the bridge pairs itself as the observer. Create a Shortcuts **Automation**: *When I receive a
  message from <your bank's sender> containing "credited"* → *Get contents of URL*:
  `POST https://upi.<domain>/ios/sms`, header `Authorization: Bearer <IOS_RELAY_SECRET>`,
  JSON body `{"text": <Shortcut Input>, "sender": <Sender>}`. Set it to run immediately without asking.
  `GET https://upi.<domain>/ios/status` (same header) shows pairing and the last relayed SMS.

Confirm with a real ₹1 order: the server log (`/opt/youpi/logs/services-<date>.log`) shows
`iOS relay: SMS …`, the gateway emits `OBSERVED_SUCCESS`, and the Shopify order appears as Paid.

## 6. Day-to-day

- Orders tagged `utr-unverified` were placed from a typed transaction ID. Check the amount and UTR
  against your bank or UPI app before fulfilling; cancel the ones that do not match.
- `grep "event " /opt/youpi/logs/services-*.log` shows what customers do on the payment page
  (download, copy id, app taps, Payment Done, time before leaving). `grep "access "` shows the funnel.
- `npm test` runs the full suite (64 suites) before any change you deploy.
- Never run `rsync` of `data/` to the server after the first deploy; the server's databases are the truth.

## 7. Prompt for Claude Code

Paste this into Claude Code opened in the cloned repository, then answer its questions:

> I want to set up this repository for my Shopify store. Read `docs/NEW_STORE_SETUP.md`,
> `docs/SHOPIFY_INTEGRATION.md` and `scripts/deploy/README.md` first. My store is
> `<store>.myshopify.com`, my domain `<domain>` is on Cloudflare, my VPS IP is `<ip>` (root SSH key
> `~/.ssh/<key>`), my receiving UPI ID is `<upi id>` with payee name `<brand>`, and my phone is an
> `<iPhone/Android>`. Walk me through every step in order, do everything you can yourself (server
> provisioning, deploy, Cloudflare tunnel, Shopify app and webhook via my browser, theme snippet,
> gateway UPI account), ask me only for secrets and logins, and finish with a real ₹1 test order that
> ends as a Paid order in Shopify. Do not touch my existing Shopify payment settings beyond adding the
> UPI manual method.
