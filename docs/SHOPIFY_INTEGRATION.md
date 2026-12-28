# Shopify Integration (apps/shopify-bridge)

Connects a Shopify store to YOUPI PG without a Shopify Payments App. Shopify checkout itself cannot
load a third-party gateway unless Shopify has approved it as a Payments App, so the integration works
around the checkout, the same way bank-transfer and UPI-link flows do on Shopify today:

1. The store offers a **manual payment method** named for UPI. The customer completes Shopify checkout
   normally (address, shipping, discounts, taxes) and the order is created with
   `financial_status = pending`.
2. Shopify's **Thank you page**, **Order status page**, and **order confirmation email** show the
   payment instructions you write for that manual method, which contain a link to the bridge:
   `https://<bridge>/pay/<order number>`.
3. The bridge looks the order up (webhook record first, then Shopify Admin API for the live outstanding
   amount), creates a YOUPI payment session for exactly that amount, and redirects the customer to the
   hosted YOUPI checkout (WhatsApp OTP, dynamic UPI QR, app deep links). After paying, the customer is
   returned to the Shopify order status page.
4. YOUPI sends signed lifecycle webhooks to the bridge. The bridge tags the Shopify order
   (`youpi-observed`, `upi-utr-<utr>`, `youpi-reconciled`, `youpi-manual-review`, ...) and, on the
   configured outcome, calls `orderMarkAsPaid` so the order flips to **Paid** in Shopify admin and in
   the customer's order status page.

```mermaid
sequenceDiagram
    participant C as Customer
    participant S as Shopify
    participant B as shopify-bridge
    participant Y as YOUPI payment-api / checkout
    C->>S: Checkout, chooses "UPI" manual method
    S-->>C: Order #1021 (pending) + pay link
    S->>B: orders/create webhook (HMAC)
    C->>B: GET /pay/1021
    B->>S: Admin API: outstanding amount for #1021
    B->>Y: POST /api/v1/payments (shopify-<id>, 599.00)
    B-->>C: 302 -> YOUPI checkout
    C->>Y: Pays via UPI
    Y->>B: OBSERVED_SUCCESS webhook (signed)
    B->>S: tagsAdd youpi-observed, upi-utr-...
    Y->>B: RECONCILED webhook (after statement import)
    B->>S: orderMarkAsPaid
```

> Read the research-scope warning in the root README before taking real money through this flow.
> By default the bridge marks a Shopify order paid only on `RECONCILED` (a bank statement line matched
> the session). Set `SHOPIFY_MARK_PAID_ON=OBSERVED_SUCCESS` to mark paid on a bank SMS / email alert
> alone; that is faster but is observer evidence, not settlement proof.

---

## 1. What you need

| Item | Where it comes from |
| :-- | :-- |
| A running YOUPI stack reachable over **public HTTPS** (payment-api, checkout-portal, and the bridge) | Cloudflare Tunnel from the host that runs `npm start` (the repo's intended topology), or any Node host. The bridge listens on port **6200**. |
| A paired observer (Android APK or Gmail) | Required: `payment-api` refuses new UPI sessions while no observer heartbeat is fresh. See `docs/OBSERVERS_SETUP.md`. |
| YOUPI merchant id, merchant API key, webhook secret | Merchant Admin (`http://localhost:6001`) → Settings. Rotate the merchant key once to obtain it; the webhook secret is shown in the same panel. |
| Shopify **manual payment method** | Shopify admin → Settings → Payments |
| Shopify **webhook signing secret** | Shopify admin → Settings → Notifications → Webhooks |
| Shopify **custom app Admin API token** with `read_orders` + `write_orders` | Shopify admin → Settings → Apps and sales channels → Develop apps |

Replace `your-store.myshopify.com` below with your store's myshopify domain (currency INR).

---

## 2. Configure YOUPI (host side)

Add to the repo-root `.env` (template at the bottom of `.env.example`):

```bash
# Bridge
SHOPIFY_BRIDGE_PORT=6200
SHOPIFY_BRIDGE_PUBLIC_URL=https://pay.yourdomain.com          # public HTTPS origin of the bridge
SHOPIFY_SHOP_DOMAIN=your-store.myshopify.com
SHOPIFY_WEBHOOK_SECRET=                                       # step 4
SHOPIFY_ADMIN_ACCESS_TOKEN=                                   # step 5 (shpat_...)
SHOPIFY_ADMIN_API_VERSION=2026-10
SHOPIFY_UPI_GATEWAY_NAMES=manual,upi
SHOPIFY_MARK_PAID_ON=RECONCILED
SHOPIFY_REQUIRE_CONFIRMATION_CODE=false

# YOUPI merchant credentials used by the bridge
YOUPI_MERCHANT_ID=00000000-0000-0000-0000-000000000001
YOUPI_MERCHANT_API_KEY=                                       # Merchant Admin → rotate key
YOUPI_WEBHOOK_SECRET=                                         # Merchant Admin → webhook secret

# The gateway must be allowed to send customers back to the store and to call the bridge
YOUPI_ALLOWED_RETURN_ORIGINS=https://your-store.myshopify.com   # add your custom domain too, e.g. https://www.yourbrand.com
YOUPI_ALLOWED_ORIGINS=https://your-store.myshopify.com
```

In **Merchant Admin → Settings** set the merchant **Webhook URL** to
`https://pay.yourdomain.com/youpi/webhook` (the bridge). If the bridge runs on the same LAN as the
gateway and you point the webhook at a private address, also set `YOUPI_ALLOW_PRIVATE_WEBHOOKS=true`.

Start everything with `npm start` (production) or `npm run dev`. The Control Center lists the bridge as
**Shopify Bridge** and `GET https://pay.yourdomain.com/health` returns `"missingConfig": []` when the
environment is complete.

---

## 3. Shopify: create the manual payment method

Shopify admin → **Settings → Payments → Manual payment methods → + Method → Create custom payment method**.

- **Custom payment method name:** `UPI – GPay / PhonePe / Paytm (pay after checkout)`
- **Additional details** (shown at checkout under the method):
  `Place the order, then pay the exact amount by UPI on the next page. Your order is confirmed once the payment is received.`
- **Payment instructions** (shown on the Thank you page, the Order status page and in the confirmation email):

```
Pay for this order by UPI:
https://pay.yourdomain.com/pay

Open the link, enter your order number (shown above), and pay with GPay, PhonePe, Paytm, CRED or any UPI app.
The order is marked paid automatically once the bank confirms the payment.
```

Save, then **activate** the method. Keep COD or other manual methods as separate methods if you use them.

The `/pay` page (no order number in the URL) lets the customer type the order number; the email link in
the next step deep-links straight to `/pay/<number>` so they usually never see the form.

---

## 4. Shopify: send order webhooks to the bridge

Shopify admin → **Settings → Notifications → Webhooks → Create webhook**:

| Field | Value |
| :-- | :-- |
| Event | `Order creation` |
| Format | `JSON` |
| URL | `https://pay.yourdomain.com/shopify/webhook` |
| Webhook API version | latest stable (2026-10 or newer) |

Optionally add `Order payment` and `Order cancellation` to the same URL; the bridge reads the
`X-Shopify-Topic` header and keeps its local record in sync.

Below the webhook list Shopify shows: *"All your webhooks will be signed with `<secret>` so you can verify
their integrity."* Copy that value into `SHOPIFY_WEBHOOK_SECRET`. Use **Send test notification** on the
webhook row; the bridge answers `{"received":true,"tracked":false,...}` for the sample payload (it is not
a pending manual-payment order), which proves the signature and URL are right.

The bridge only tracks orders whose `financial_status` is `pending` and whose gateway name matches
`SHOPIFY_UPI_GATEWAY_NAMES` (case-insensitive substring; Shopify reports custom manual methods as
`manual` in most payloads, so the default `manual,upi` is normally right). Every other order is
acknowledged and ignored.

---

## 5. Shopify: app credentials (marks orders paid)

Shopify now creates custom apps in the **Dev Dashboard** (Settings → Apps and sales channels → Develop
apps → *Build apps in Dev Dashboard*):

1. **Create an app** → name `YOUPI UPI bridge`, leave the URLs as they are, and under **API access →
   Scopes** enter `read_orders,write_orders` → **Create app** → **Release**.
2. Overview → **Test app** → pick your store. For a store in your own organization the install is
   granted immediately and the app appears under *Apps* in the store admin.
3. Settings → **Credentials**: copy the **Client ID** into `SHOPIFY_CLIENT_ID` and the **Client secret**
   into `SHOPIFY_CLIENT_SECRET`. There is no static Admin API token any more; the bridge exchanges these
   for a 24-hour token (client credentials grant) and refreshes it automatically.
   Legacy custom apps that still show an `shpat_…` token can set `SHOPIFY_ADMIN_ACCESS_TOKEN` instead.

The bridge uses the credentials for four operations only: look up an order by number, `tagsAdd`,
`metafieldsSet` (`youpi.last_event`), and `orderMarkAsPaid`.

`scripts/shopify-bridge-setup.sh` prompts for the two secrets (not echoed), writes them to `.env`,
verifies the connection with `apps/shopify-bridge/src/verify.js`, and restarts the stack.

---

## 6. Shopify: put the pay button in the order confirmation email (recommended)

Shopify admin → **Settings → Notifications → Customer notifications → Order confirmation → Edit code**.
Right after the opening `{% if payment_terms %}`/order-summary block (anywhere above the footer works),
add:

```liquid
{% if financial_status == 'pending' %}
  <table class="row section" style="margin-top:16px">
    <tr><td class="section__cell">
      <h3 style="margin:0 0 8px">Complete your UPI payment</h3>
      <p style="margin:0 0 12px">Order {{ order_name }} is reserved. Pay the exact amount by UPI to confirm it.</p>
      <table class="button main-button-section"><tr><td class="button__cell">
        <a href="https://pay.yourdomain.com/pay/{{ order_number }}?c={{ order.confirmation_number }}" class="button__text">Pay {{ total_price | money_with_currency }} with UPI</a>
      </td></tr></table>
    </td></tr>
  </table>
{% endif %}
```

Use **Preview** to check the block renders. If your template does not expose `financial_status`, drop
the `{% if %}` guard; the link is harmless on paid orders (the bridge shows "Already paid").

If you set `SHOPIFY_REQUIRE_CONFIRMATION_CODE=true`, `/pay/<number>` only works with the
`?c=<confirmation number>` from this email link; the typed-in `/pay` form then cannot be used.

---

## 7. Test the loop

1. Place a test order on the storefront with the UPI manual method (use a ₹1–₹10 product).
2. Shopify shows the Thank you page with your instructions; the bridge log prints
   `Tracking #10xx (…) -> https://pay.yourdomain.com/pay/10xx`.
3. Open the pay link: you are redirected to the YOUPI checkout for the exact order total. Pay.
4. Within seconds the Shopify order gains the tags `youpi-observed` and `upi-utr-<12 digits>`.
5. Import the bank statement in Merchant Admin (or, for a controlled test, use **Confirm** on the
   payment in the admin queue). The order receives `youpi-reconciled` and flips to **Paid**.
6. The customer's order status page now shows the order as paid.

Local dry run without Shopify or a phone (what the repo's tests do): run `npm test` (the suite
`apps/shopify-bridge/src/__tests__/shopify-bridge.test.js` drives both webhook directions against mock
Shopify and payment-api servers) and, for a live redirect, start `payment-api` with `NODE_ENV=test`
(skips the observer-health gate), post a signed sample `orders/create` to `/shopify/webhook`, then open
`/pay/<number>`.

---

## 7b. Pay-first checkout (customer pays before the order exists)

The post-checkout link above is Shopify's standard pattern for UPI, but some stores want the usual
gateway feel: pay first, then see the thank-you page. The bridge supports that by taking over the
checkout step:

1. `node scripts/shopify-theme-install.js` writes `snippets/youpi-pay-first.liquid` into the live theme
   and renders it before `</body>`. The snippet reroutes every **Checkout** button (cart page and cart
   drawer) to `POST <bridge>/checkout/start` with the contents of `/cart.js`, and hides Shop Pay /
   accelerated-checkout buttons so they cannot bypass it. Run it again whenever the bridge URL changes;
   `--uninstall` restores the layout.
2. `/checkout/<id>` collects contact + shipping address (Indian states, 6-digit PIN). Shopify prices the
   cart via `draftOrderCalculate`, including automatic discounts, taxes and the shipping rates for that
   address. The review page shows the rates and the exact total.
3. **Pay with UPI** creates the draft order (`draftOrderCreate`, inventory reserved for 30 minutes, tags
   `youpi-upi`, `pay-first`) and a YOUPI session for the draft total (`orderId = shopify-draft-<id>`),
   then redirects to the YOUPI checkout.
4. The gateway webhook (`OBSERVED_SUCCESS` by default, see `SHOPIFY_COMPLETE_DRAFT_ON`) completes the
   draft with `draftOrderComplete`, which creates the real order **already marked paid**, tags it
   `youpi-observed` + `upi-utr-<utr>`, and the customer's "Confirming your payment…" page redirects to
   Shopify's own order status page (the thank-you page). A later `RECONCILED` adds `youpi-reconciled`.
5. `FAILED` / `EXPIRED` / `CANCELLED` leave no order; the customer can retry from the same checkout link.
6. **No OTP step.** Because the bridge already collected and validated the buyer's name, phone and
   email, it creates the gateway session with `customer.verified = true` (honoured only for
   merchant-key-authenticated, server-to-server calls). The gateway finds-or-creates the customer,
   binds them to the session, and returns a `customerToken`; the bridge appends it to the checkout
   URL as `#ct=…` and the hosted checkout adopts it instead of asking for a WhatsApp OTP.
   `MANUAL_REVIEW` or an amount mismatch parks the checkout as "under review" and creates nothing.

Requirements beyond section 5: app scopes `read_products`, `read_draft_orders`, `write_draft_orders`,
`read_themes`, `write_themes`, **and** *Protected customer data access* declared on the app
(Dev Dashboard → app → Settings → Protected customer data access → Manage → Store management, with the
name / email / phone / address fields). Without it, Shopify answers `ACCESS_DENIED` for
`CalculatedDraftOrder`. Also add the bridge origin to `YOUPI_ALLOWED_RETURN_ORIGINS`.

Trade-offs: discount codes are not collected (automatic discounts still apply), Shopify's fraud analysis
does not run on draft-completed orders, and there is no Shop Pay. Keep the manual method from section 3
active so that anyone who still reaches Shopify's own checkout can complete it.

---

## 8. Bridge endpoints

| Method & path | Caller | Purpose |
| :-- | :-- | :-- |
| `GET /health` | you / uptime monitor | Status and the list of missing env vars |
| `GET /pay`, `POST /pay` | customer | Order-number form |
| `GET /pay/:orderNumber[?c=CONFIRMATION]` | customer | Creates (or reuses) the YOUPI session and 302-redirects to checkout |
| `POST /shopify/webhook` | Shopify | `orders/create` (+ optional `orders/paid`, `orders/cancelled`); HMAC-SHA256 base64 verified over the raw body |
| `POST /youpi/webhook` | YOUPI payment-api | Signed lifecycle outcomes; deduplicated by `X-Gateway-Delivery-Id` |

Outcome handling:

| Gateway event | Bridge action on the Shopify order |
| :-- | :-- |
| `OBSERVED_SUCCESS` (UPI) | tags `youpi-observed`, `upi-utr-<utr>`, metafield `youpi.last_event`; marks paid only if listed in `SHOPIFY_MARK_PAID_ON` |
| `RECONCILED` (UPI) | tags `youpi-reconciled`; `orderMarkAsPaid` (default) — exactly once per order, retries are safe |
| `MANUAL_REVIEW` | tags `youpi-manual-review`, `youpi-needs-review`; never marks paid |
| amount / currency / session mismatch | tags `youpi-mismatch`, `youpi-needs-review`; never marks paid |
| `SUCCESS` for COD / counter methods | tag only; not a bank settlement |
| `FAILED`, `EXPIRED`, `CANCELLED` | tag, and the customer can reopen `/pay/<number>` for a fresh attempt |

If Shopify's Admin API is unreachable while handling a gateway webhook, the bridge answers `502` so the
gateway retries the delivery later (backoff up to 1 hour). State lives in `data/shopify_bridge.sqlite`.

---

## 9. Limits to know

- **Not a checkout payment method.** The customer pays after the order exists; unpaid orders stay
  `pending` and should be auto-cancelled by a Shopify Flow / app or reviewed manually. Inventory is
  reserved by Shopify for pending orders as usual.
- **Order edits after a session was created** change the amount; the gateway rejects a second session
  for the same order id with `ORDER_AMOUNT_MISMATCH` and the customer sees a "contact support" page.
  Settle such orders manually.
- **Shopify Basic plan** cannot customize the Thank you / Order status pages without a Shopify app
  (checkout UI extensions). The manual-method instructions and the confirmation email are the supported
  places for the pay link; script tags on the Order status page were sunset on 26 August 2026.
- Everything in the root README's *Research Scope, Usage Limits & Safety* section applies unchanged.
