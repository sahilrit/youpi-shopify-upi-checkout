import http from 'node:http';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { YoupiPaymentClient } from '@youpi/merchant-sdk';
import { toRupeesString } from '@youpi/common';
import { loadBridgeConfig, describeMissingConfig } from './config.js';
import { BridgeLedger } from './ledger.js';
import { ShopifyAdminClient, normalizeWebhookOrder } from './shopify-admin.js';
import { renderPayForm, renderMessage } from './views.js';
import { renderCheckoutForm, renderReview, renderWaiting, renderCheckoutMessage, renderClaimPage, claimFormCard, INDIAN_STATES } from './checkout-views.js';
import { IosSmsRelay } from './ios-relay.js';

const MAX_BODY_BYTES = 1024 * 1024;
/** Accepted clock skew for an inbound YOUPI webhook; must cover the gateway's 1-hour retry schedule. */
const YOUPI_WEBHOOK_MAX_SKEW_MS = 2 * 60 * 60 * 1000;
const ORDER_ID_PREFIX = 'shopify-';
const DRAFT_ID_PREFIX = 'shopify-draft-';
const CHECKOUT_TTL_MS = 2 * 60 * 60 * 1000;
const PAID_STATUSES = new Set(['paid', 'partially_refunded', 'refunded']);
const RETRYABLE_OUTCOMES = new Set(['FAILED', 'EXPIRED', 'CANCELLED']);
/** A cancel/expiry is provisional for this long: the gateway may re-create the session on the payer's device
 *  ("rebound") and the bank alert can still complete the order. Only after this do we show "not completed". */
const FAILURE_GRACE_MS = 2 * 60 * 1000;
/** Customer-typed UPI transaction ID / UTR after normalisation (spaces removed, upper-cased). Banks issue 12 digits; some apps show longer alphanumeric refs. */
const UTR_PATTERN = /^[A-Z0-9-]{10,35}$/;
const UTR_INVALID_MESSAGE = 'Enter the 12-digit UPI transaction ID / UTR shown in your payment app';
const UTR_DUPLICATE_MESSAGE = 'This transaction ID was already used for another order.';
/** Checkout statuses that already produced a Shopify order ('claimed' = created with payment pending from a customer UTR claim). */
const ORDER_PLACED_STATUSES = new Set(['completed', 'claimed']);
/** Coarse browser class for funnel logs: in-app browsers vs plain mobile vs desktop; never the raw UA. */
function uaClassOf(ua) {
  ua = String(ua || '');
  const os = /Android/i.test(ua) ? 'android' : /iPhone|iPad/i.test(ua) ? 'ios' : 'other';
  if (/Instagram/i.test(ua)) return `instagram-${os}`;
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return `facebook-${os}`;
  if (/curl|bot|spider|crawl/i.test(ua)) return 'bot';
  return os === 'other' ? 'desktop' : os;
}
const PAGE_EVENT_NAMES = new Set(['qr_shown', 'download_tap', 'share_ok', 'share_cancel', 'download_link', 'open_image', 'qr_not_ready', 'cred_tap', 'app_tap', 'claim_link', 'payment_done', 'leave', 'back_store', 'copy_id', 'open_browser', 'app_tap_failed']);
const isValidEmail = (e) => /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(String(e || ''));
const isValidIndianPhone = (p) => /^\+91[6-9][0-9]{9}$/.test(String(p || ''));

function effectiveCheckoutStatus(checkout) {
  if (checkout.status === 'claimed') return 'completed';
  if (checkout.status === 'failed' && checkout.updatedAt) {
    const age = Date.now() - Date.parse(checkout.updatedAt);
    if (Number.isFinite(age) && age < FAILURE_GRACE_MS) return 'awaiting_payment';
  }
  return checkout.status;
}

export function normalizeUtr(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, '').toUpperCase();
}

export class ShopifyBridgeServer {
  constructor(options = {}) {
    this.config = loadBridgeConfig(options);
    this.ledger = options.ledger || new BridgeLedger(this.config.ledgerPath);
    this.shopify = options.shopifyClient || new ShopifyAdminClient({
      shopDomain: this.config.shopDomain,
      accessToken: this.config.adminAccessToken,
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      apiVersion: this.config.adminApiVersion,
      apiBase: this.config.adminApiBase,
      fetchImpl: options.fetchImpl || fetch
    });
    this.youpi = options.youpiClient || new YoupiPaymentClient({
      apiUrl: this.config.youpi.apiUrl,
      merchantId: this.config.youpi.merchantId,
      apiKey: this.config.youpi.apiKey,
      webhookSecret: this.config.youpi.webhookSecret
    });
    this.log = options.logger || ((...args) => console.log('[Shopify Bridge]', ...args));
    this.iosRelay = options.iosRelay || new IosSmsRelay({ ledger: this.ledger, config: this.config, logger: this.log, fetchImpl: options.fetchImpl || fetch });
  }

  createServer() {
    return http.createServer((req, res) => {
      const startedAt = Date.now();
      res.on('finish', () => this.logAccess(req, res, Date.now() - startedAt));
      this.handle(req, res).catch(err => {
        this.log('Unhandled error:', err?.stack || err);
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
        else res.end();
      });
    });
  }

  /**
   * One compact line per customer-facing request so the checkout funnel (start → form → pay →
   * payment page → return/claim) can be read from the service log. Health checks, the iOS relay and
   * webhooks are skipped; the user agent is reduced to a coarse class and no customer data is logged.
   */
  logAccess(req, res, ms) {
    try {
      const path = String(req.url || '').split('?')[0];
      if (!/^\/(checkout|pay)(\/|$)/.test(path)) return;
      const ua = String(req.headers['user-agent'] || '');
      const uaClass = uaClassOf(ua);
      const ref = String(req.headers.referer || '').replace(/^https?:\/\//, '').split('?')[0].slice(0, 60);
      const masked = path.replace(/\/checkout\/[a-f0-9]{16,32}/, '/checkout/<id>').replace(/\/pay\/[^/]+/, '/pay/<n>');
      this.log(`access ${req.method} ${masked} ${res.statusCode} ${ms}ms ua=${uaClass} ref=${ref || '-'}`);
    } catch { /* logging must never break a request */ }
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://bridge.local');
    const { pathname } = url;
    const method = req.method || 'GET';

    if (pathname === '/health' && method === 'GET') {
      return sendJson(res, 200, {
        status: 'UP',
        service: 'shopify-bridge',
        shop: this.config.shopDomain || null,
        missingConfig: describeMissingConfig(this.config),
        iosRelay: this.iosRelay?.enabled ? { paired: this.iosRelay.state.paired, lastSmsAt: this.iosRelay.state.lastSmsAt, lastHeartbeatAt: this.iosRelay.state.lastHeartbeatAt, lastError: this.iosRelay.state.lastError } : null,
        timestamp: new Date().toISOString()
      });
    }

    if ((pathname === '/' || pathname === '/pay' || pathname === '/pay/') && method === 'GET') {
      // The bridge root is not a customer destination: anyone landing here (e.g. via an old "back to
      // store" fallback) is sent to the store. The order-number form stays available at /pay?form=1.
      if (this.config.storeUrl && url.searchParams.get('form') !== '1') {
        res.writeHead(302, { Location: this.config.storeUrl, 'Cache-Control': 'no-store' });
        return res.end();
      }
      return sendHtml(res, 200, renderPayForm(this.config.brandName));
    }

    if (pathname === '/pay' && method === 'POST') {
      const raw = await readBody(req);
      const form = new URLSearchParams(raw);
      const ref = String(form.get('order') || '').trim();
      const number = parseOrderNumber(ref);
      if (!number) return sendHtml(res, 400, renderPayForm(this.config.brandName, { error: 'Please enter a valid order number.', orderNumber: ref }));
      res.writeHead(303, { Location: `/pay/${number}` });
      return res.end();
    }

    const payMatch = pathname.match(/^\/pay\/([^/]+)$/);
    if (payMatch && method === 'GET') {
      return this.handlePayRedirect(req, res, decodeURIComponent(payMatch[1]), url.searchParams.get('c'));
    }

    // ---- pay-first checkout ----
    if (pathname === '/checkout/start' && method === 'POST') return this.handleCheckoutStart(req, res);
    // The gateway page sends a blocked/failed customer to <bridge>/order-failed?paymentId=…: route
    // them to their checkout's return page (claim form / retry) instead of a 404.
    if (pathname === '/order-failed' && method === 'GET') {
      const byPayment = this.ledger.findCheckoutByPaymentId(url.searchParams.get('paymentId'));
      const target = byPayment ? `/checkout/${byPayment.id}/return` : `${this.config.storeUrl || ''}/cart`;
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
      return res.end();
    }
    const co = pathname.match(/^\/checkout\/([a-f0-9]{16,32})(?:\/(address|pay|return|status|claim|store|event))?$/);
    if (co) {
      const checkout = this.ledger.findCheckout(co[1]);
      if (!checkout) return sendHtml(res, 404, renderCheckoutMessage(this.config.brandName, 'Checkout not found', 'This checkout link has expired. Please start again from your cart.', { link: `${this.config.storeUrl}/cart`, linkText: 'Back to cart' }));
      const sub = co[2] || '';
      if (sub === '' && method === 'GET') return this.handleCheckoutForm(req, res, checkout);
      if (sub === 'address' && method === 'POST') return this.handleCheckoutAddress(req, res, checkout);
      if (sub === 'pay' && (method === 'POST' || method === 'GET')) return this.handleCheckoutPay(req, res, checkout);
      if (sub === 'return' && method === 'GET') return this.handleCheckoutReturn(req, res, checkout, { forceClaim: url.searchParams.get('claim') === '1' });
      if (sub === 'status' && method === 'GET') return this.handleCheckoutStatus(req, res, checkout);
      if (sub === 'claim' && method === 'GET') return this.handleCheckoutClaimForm(req, res, checkout);
      if (sub === 'claim' && method === 'POST') return this.handleCheckoutClaim(req, res, checkout);
      if (sub === 'event' && method === 'POST') {
        // Payment-page funnel beacon (sendBeacon / no-cors POST, body "name=...&detail=..."): one log
        // line, no customer data. Used to see what people actually do on the QR page.
        const raw = await readBody(req);
        const f = new URLSearchParams(String(raw || '').slice(0, 300));
        const name = String(f.get('name') || '').slice(0, 24);
        const detail = String(f.get('detail') || '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 40);
        if (PAGE_EVENT_NAMES.has(name)) this.log(`event ${name}${detail ? ' ' + detail : ''} checkout=${checkout.id} ua=${uaClassOf(req.headers['user-agent'])}`);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (sub === 'store' && method === 'GET') {
        // "Back to store" from the payment page: the product/cart page the buyer came from.
        res.writeHead(302, { Location: checkout.returnTo || this.config.storeUrl || '/', 'Cache-Control': 'no-store' });
        return res.end();
      }
    }

    // ---- iPhone SMS relay (observer) ----
    if (pathname === '/ios/sms' || pathname === '/ios/status' || pathname === '/ios/ping') {
      if (!this.iosRelay.enabled) return sendJson(res, 404, { error: 'iOS relay not configured (IOS_RELAY_SECRET)' });
      if (!this.iosRelay.authorized(req)) {
        // Visible in the service log so a phone posting with a stale secret is distinguishable from a phone that never posts.
        this.log(`iOS relay: rejected ${method} ${pathname} (bad or missing secret) ua=${String(req.headers['user-agent'] || '').slice(0, 40)}`);
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      if (pathname === '/ios/status' && method === 'GET') return sendJson(res, 200, this.iosRelay.status());
      if (pathname === '/ios/ping') return sendJson(res, 200, { ok: true, at: new Date().toISOString() });
      if (pathname === '/ios/sms' && method === 'POST') {
        const raw = await readBody(req);
        if (raw === null) return sendJson(res, 413, { error: 'Payload too large' });
        let text = '', sender = '', receivedAt = '';
        const ct = String(req.headers['content-type'] || '');
        if (ct.includes('application/json')) {
          try { const b = JSON.parse(raw || '{}'); text = b.text ?? b.message ?? b.body ?? b.sms ?? ''; sender = b.sender ?? b.from ?? ''; receivedAt = b.receivedAt ?? b.date ?? ''; } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
        } else {
          const f = new URLSearchParams(raw || ''); text = f.get('text') || f.get('message') || f.get('body') || ''; sender = f.get('sender') || f.get('from') || ''; receivedAt = f.get('receivedAt') || '';
        }
        try {
          const out = await this.iosRelay.relaySms({ text, sender, receivedAt });
          this.log(`iOS relay: SMS from ${sender || '?'} (${String(text).length} chars) -> gateway ${out.status} ${JSON.stringify(out.body || {}).slice(0, 160)}`);
          return sendJson(res, out.status >= 500 ? 502 : 200, { relayed: out.status < 400, gatewayStatus: out.status, gateway: out.body });
        } catch (err) {
          this.log(`iOS relay error: ${err.message}`);
          return sendJson(res, 502, { error: err.message });
        }
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (pathname === '/shopify/webhook' && method === 'POST') {
      return this.handleShopifyWebhook(req, res);
    }

    if (pathname === '/youpi/webhook' && method === 'POST') {
      return this.handleYoupiWebhook(req, res);
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  // ---------------------------------------------------------------------------
  // Customer: /pay/:orderNumber -> YOUPI checkout
  // ---------------------------------------------------------------------------
  async handlePayRedirect(req, res, ref, confirmationCode) {
    const brand = this.config.brandName;
    const number = parseOrderNumber(ref);
    if (!number) return sendHtml(res, 400, renderPayForm(brand, { error: 'That order number does not look right.', orderNumber: ref }));

    let order = this.ledger.findOrderByNumber(number);
    // Shopify is the source of truth for the amount still owed; refresh when we can.
    if (this.shopify.enabled) {
      try {
        const fresh = await this.shopify.getOrderByNumber(number);
        if (fresh) order = this.ledger.upsertOrder(fresh);
      } catch (err) {
        this.log(`Could not refresh order #${number} from Shopify: ${err.message}`);
        if (!order) return sendHtml(res, 503, renderMessage(brand, 'Please try again', 'We could not look up your order right now. Please retry in a minute.'));
      }
    }
    if (!order) return sendHtml(res, 404, renderPayForm(brand, { error: `We could not find order #${number}. Check the number and try again.`, orderNumber: String(number) }));

    if (this.config.requireConfirmationCode && order.confirmationNumber) {
      if (!confirmationCode || confirmationCode.trim().toUpperCase() !== String(order.confirmationNumber).toUpperCase()) {
        return sendHtml(res, 403, renderMessage(brand, 'Link not valid', 'Please open the payment link from your order confirmation email.'));
      }
    }

    if (PAID_STATUSES.has(order.financialStatus) || this.ledger.isPaidClaimed(order.orderId)) {
      return sendHtml(res, 200, renderMessage(brand, 'Already paid', `Order ${order.orderName} is already marked as paid. Thank you!`, { link: order.statusUrl, linkText: 'View order status' }));
    }
    if (order.financialStatus && order.financialStatus !== 'pending') {
      return sendHtml(res, 409, renderMessage(brand, 'Payment not available', `Order ${order.orderName} is ${order.financialStatus} and cannot be paid online.`, { link: order.statusUrl, linkText: 'View order status' }));
    }
    if (order.currency !== 'INR') {
      return sendHtml(res, 409, renderMessage(brand, 'Payment not available', 'UPI payments are only available for orders in INR.'));
    }
    if (order.totalPaise <= 0) {
      return sendHtml(res, 409, renderMessage(brand, 'Nothing to pay', `Order ${order.orderName} has no outstanding balance.`, { link: order.statusUrl, linkText: 'View order status' }));
    }

    let payment;
    try {
      payment = await this.youpi.createPayment({
        orderId: `${ORDER_ID_PREFIX}${order.orderId}`,
        amount: toRupeesString(order.totalPaise),
        currency: 'INR',
        returnUrl: order.statusUrl || undefined,
        idempotencyKey: `${ORDER_ID_PREFIX}${order.orderId}`,
        metadata: {
          source: 'shopify',
          shop: this.config.shopDomain,
          shopifyOrderId: order.orderId,
          shopifyOrderGid: order.orderGid,
          shopifyOrderName: order.orderName
        }
      });
    } catch (err) {
      this.log(`createPayment failed for ${order.orderName}: ${err.message}`);
      const mismatch = /ORDER_AMOUNT_MISMATCH/.test(err.message);
      const observersDown = /OBSERVERS_UNHEALTHY/.test(err.message);
      if (observersDown) {
        return sendHtml(res, 503, renderMessage(brand, 'UPI payments paused',
          `UPI payment for order ${order.orderName} is temporarily paused while the payment system reconnects. Please try this link again in a minute.`,
          { link: `/pay/${order.orderNumber}`, linkText: 'Try again' }));
      }
      return sendHtml(res, 502, renderMessage(brand, 'Payment unavailable',
        mismatch
          ? `The amount for order ${order.orderName} changed after a payment was started. Please contact support to complete payment.`
          : 'We could not start the UPI payment right now. Please try again shortly.'));
    }

    this.ledger.attachPayment(order.orderId, payment.paymentId, payment.status);
    if (!payment.checkoutUrl) {
      return sendHtml(res, 502, renderMessage(brand, 'Payment unavailable', 'The payment gateway did not return a checkout page. Please try again.'));
    }
    res.writeHead(302, { Location: payment.checkoutUrl, 'Cache-Control': 'no-store' });
    res.end();
  }

  // ---------------------------------------------------------------------------
  // Pay-first checkout: cart -> bridge form -> draft order -> YOUPI -> paid order
  // ---------------------------------------------------------------------------
  async handleCheckoutStart(req, res) {
    const raw = await readBody(req);
    if (raw === null) return sendJson(res, 413, { error: 'Payload too large' });
    const ct = String(req.headers['content-type'] || '');
    let cartJson = '';
    let returnTo = '';
    if (ct.includes('application/json')) {
      try { const b = JSON.parse(raw); cartJson = typeof b.cart === 'string' ? b.cart : JSON.stringify(b.cart || b); returnTo = b.return_to || ''; } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    } else {
      const form = new URLSearchParams(raw);
      cartJson = form.get('cart') || '';
      returnTo = form.get('return_to') || '';
    }
    let cart;
    try { cart = JSON.parse(cartJson); } catch { return sendHtml(res, 400, renderCheckoutMessage(this.config.brandName, 'Cart not readable', 'We could not read your cart. Please go back and try again.', { link: `${this.config.storeUrl}/cart`, linkText: 'Back to cart' })); }
    const items = (Array.isArray(cart.items) ? cart.items : [])
      .map(i => ({ variantId: Number(i.variant_id ?? i.variantId ?? i.id), quantity: Math.max(1, Math.min(999, Number(i.quantity) || 1)), properties: i.properties && typeof i.properties === 'object' ? i.properties : null }))
      .filter(i => Number.isInteger(i.variantId) && i.variantId > 0);
    if (!items.length) return sendHtml(res, 400, renderCheckoutMessage(this.config.brandName, 'Your cart is empty', 'Add something to your cart first.', { link: `${this.config.storeUrl}/`, linkText: 'Back to store' }));
    if (!this.shopify.enabled) return sendHtml(res, 503, renderCheckoutMessage(this.config.brandName, 'Checkout unavailable', 'The checkout is not configured yet. Please try again later.'));
    const id = crypto.randomBytes(12).toString('hex');
    const safeReturn = /^https:\/\/[a-z0-9.-]+\.myshopify\.com(\/|$)/i.test(returnTo) || (this.config.storeUrl && String(returnTo).startsWith(this.config.storeUrl)) ? returnTo : null;
    this.ledger.createCheckout({ id, items, returnTo: safeReturn });
    res.writeHead(303, { Location: `/checkout/${id}`, 'Cache-Control': 'no-store' });
    res.end();
  }

  draftInputFor(checkout, { withAddress = true, withShipping = true } = {}) {
    const input = {
      lineItems: checkout.items.map(i => ({
        variantId: `gid://shopify/ProductVariant/${i.variantId}`,
        quantity: i.quantity,
        ...(i.properties ? { customAttributes: Object.entries(i.properties).filter(([, v]) => v != null && v !== '').slice(0, 20).map(([key, value]) => ({ key: String(key).slice(0, 255), value: String(value).slice(0, 255) })) } : {})
      })),
      acceptAutomaticDiscounts: true,
      presentmentCurrencyCode: 'INR'
    };
    // Contact fields are only sent once they are valid and only with an address: a saved invalid
    // phone (kept so the form can re-fill it) must never make Shopify reject the cart pricing.
    const email = withAddress && isValidEmail(checkout.contact?.email) ? checkout.contact.email : null;
    const phone = withAddress && isValidIndianPhone(checkout.contact?.phone) ? checkout.contact.phone : null;
    if (email) input.email = email;
    if (phone) input.phone = phone;
    if (withAddress && checkout.address) {
      const a = checkout.address;
      const addr = { firstName: a.firstName, lastName: a.lastName || undefined, address1: a.address1, address2: a.address2 || undefined, city: a.city, provinceCode: a.provinceCode, zip: a.zip, countryCode: this.config.countryCode, phone: phone || undefined };
      input.shippingAddress = addr;
      input.billingAddress = addr;
    }
    if (withShipping && checkout.shipping?.handle) {
      input.shippingLine = { shippingRateHandle: checkout.shipping.handle };
    }
    return input;
  }

  /** Shopify order status (thank-you) page for a checkout whose order exists, else null. */
  placedOrderUrl(checkout) {
    if (!ORDER_PLACED_STATUSES.has(checkout.status)) return null;
    return checkout.statusPageUrl || this.config.storeUrl || null;
  }

  async handleCheckoutForm(req, res, checkout) {
    const brand = this.config.brandName;
    const placed = this.placedOrderUrl(checkout);
    if (placed) { res.writeHead(302, { Location: placed }); return res.end(); }
    if (checkout.status === 'awaiting_payment') {
      // Browser "back" from the payment page lands here: the buyer wants the store, not a waiting
      // screen. The transaction-ID page stays reachable via /return and /claim.
      const back = checkout.returnTo || this.config.storeUrl;
      if (back) { res.writeHead(302, { Location: back, 'Cache-Control': 'no-store' }); return res.end(); }
      return this.handleCheckoutReturn(req, res, checkout);
    }
    let calc = null;
    try {
      calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: false, withShipping: false }));
    } catch (err) {
      // The form is still usable without the price summary; the exact total is shown at payment.
      this.log(`calculateDraft (cart) failed for ${checkout.id}: ${err.message}`);
      calc = null;
    }
    sendHtml(res, 200, renderCheckoutForm(brand, checkout, calc, this.formOptions()));
  }

  /** Options shared by every render of the one-page form (branding + reassurance). */
  formOptions(extra = {}) {
    return { storeUrl: this.config.storeUrl, pixelId: this.config.metaPixelId, logoUrl: this.config.brandLogoUrl, freeShipping: this.config.freeShipping, trustLine: this.config.trustLine, ...extra };
  }

  /**
   * Validates contact + address fields from a form body. Email is optional; phone is required.
   * The form asks for one "Full name" (split into first/last for Shopify); the older
   * firstName/lastName fields are still accepted.
   */
  parseContactAndAddress(f) {
    const g = (k) => String(f.get(k) || '').trim();
    const contact = { email: g('email').toLowerCase() || null, phone: g('phone').replace(/[^0-9+]/g, '') };
    let firstName = g('firstName');
    let lastName = g('lastName');
    const fullName = g('fullName').replace(/\s+/g, ' ');
    if (fullName && !firstName) {
      const parts = fullName.split(' ');
      firstName = parts.shift();
      lastName = parts.join(' ');
    }
    const address = { firstName, lastName, address1: g('address1'), address2: g('address2'), city: g('city'), zip: g('zip'), provinceCode: g('provinceCode').toUpperCase() };
    const errors = [];
    if (contact.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact.email)) errors.push('Please enter a valid email address, or leave it blank.');
    if (!/^(\+91)?[6-9][0-9]{9}$/.test(contact.phone.replace(/^0/, ''))) errors.push('Please enter a valid 10-digit Indian mobile number.');
    if (!address.firstName) errors.push('Please enter the name of the person receiving the parcel.');
    if (!address.address1 || !address.city) errors.push('Please enter your street address and city.');
    if (!/^[1-9][0-9]{5}$/.test(address.zip)) errors.push('Please enter a valid 6-digit PIN code.');
    if (!INDIAN_STATES.some(([code]) => code === address.provinceCode)) errors.push('Please select your state.');
    if (!contact.phone.startsWith('+')) contact.phone = `+91${contact.phone.replace(/^0/, '')}`;
    return { contact, address, errors };
  }

  /** Shopify shipping rates for the saved address; the cheapest one is selected automatically. */
  async resolveShipping(checkout) {
    const calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: true, withShipping: false }));
    const rates = (calc.availableShippingRates || []).map(r => ({ handle: r.handle, title: r.title, price: r.price }));
    rates.sort((a, b) => Number(a.price?.amount || 0) - Number(b.price?.amount || 0));
    const chosen = rates[0] ? { handle: rates[0].handle, title: rates[0].title, amount: rates[0].price.amount } : null;
    return { calc, rates, chosen };
  }

  async handleCheckoutAddress(req, res, checkout) {
    const brand = this.config.brandName;
    const raw = await readBody(req);
    const f = new URLSearchParams(raw || '');
    const { contact, address, errors } = this.parseContactAndAddress(f);
    checkout = this.ledger.updateCheckout(checkout.id, { contact, address, status: errors.length ? 'cart' : 'address' });
    if (errors.length) {
      let calc = null;
      try { calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: false, withShipping: false })); } catch { /* summary optional */ }
      return sendHtml(res, 400, renderCheckoutForm(brand, checkout, calc, this.formOptions({ errors })));
    }
    let calc;
    try {
      calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: true, withShipping: false }));
    } catch (err) {
      this.log(`calculateDraft (address) failed for ${checkout.id}: ${err.message}`);
      return sendHtml(res, 400, renderCheckoutForm(brand, checkout, null, this.formOptions({ errors: ['Shopify could not accept this address. Please check it and try again.'] })));
    }
    const rates = (calc.availableShippingRates || []).map(r => ({ handle: r.handle, title: r.title, price: r.price }));
    const chosen = rates[0] ? { handle: rates[0].handle, title: rates[0].title, amount: rates[0].price.amount } : null;
    checkout = this.ledger.updateCheckout(checkout.id, { shipping: chosen, totals: { rates }, status: 'address' });
    if (chosen) {
      try { calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: true, withShipping: true })); } catch { /* keep address calc */ }
    }
    sendHtml(res, 200, renderReview(brand, checkout, calc, rates, { storeUrl: this.config.storeUrl, logoUrl: this.config.brandLogoUrl }));
  }

  async handleCheckoutPay(req, res, checkout) {
    const brand = this.config.brandName;
    const placed = this.placedOrderUrl(checkout);
    if (placed) { res.writeHead(302, { Location: placed }); return res.end(); }
    if (req.method === 'POST') {
      const raw = await readBody(req);
      const f = new URLSearchParams(raw || '');
      if (f.has('phone') || f.has('address1')) {
        // One-page checkout: contact + address arrive together with the pay action.
        const { contact, address, errors } = this.parseContactAndAddress(f);
        checkout = this.ledger.updateCheckout(checkout.id, { contact, address, status: errors.length ? 'cart' : 'address', shipping: null, draftGid: null, draftId: null, draftName: null, totalPaise: null });
        if (errors.length) {
          let calc = null;
          try { calc = await this.shopify.calculateDraft(this.draftInputFor(checkout, { withAddress: false, withShipping: false })); } catch { /* summary optional */ }
          return sendHtml(res, 400, renderCheckoutForm(brand, checkout, calc, this.formOptions({ errors })));
        }
        try {
          let resolved;
          try {
            resolved = await this.resolveShipping(checkout);
          } catch (err) {
            // Email is optional: when Shopify rejects it (e.g. "gmail.coms"), drop it and go on.
            if (/email/i.test(err.message) && checkout.contact?.email) {
              this.log(`resolveShipping: Shopify rejected email for ${checkout.id}; retrying without it`);
              checkout = this.ledger.updateCheckout(checkout.id, { contact: { ...checkout.contact, email: null } });
              resolved = await this.resolveShipping(checkout);
            } else {
              throw err;
            }
          }
          checkout = this.ledger.updateCheckout(checkout.id, { shipping: resolved.chosen, totals: { rates: resolved.rates } });
        } catch (err) {
          this.log(`resolveShipping failed for ${checkout.id}: ${err.message}`);
          const msg = /phone/i.test(err.message) ? 'Please check your mobile number: enter the 10-digit number you use for UPI, without spaces or +91.'
            : /zip|postal|pin/i.test(err.message) ? 'Please check the PIN code and state.'
            : 'We could not accept this address. Please check the details and try again.';
          return sendHtml(res, 400, renderCheckoutForm(brand, checkout, null, this.formOptions({ errors: [msg] })));
        }
      } else {
        const handle = String(f.get('shippingRateHandle') || '').trim();
        const rates = checkout.totals?.rates || [];
        const rate = rates.find(r => r.handle === handle) || rates[0];
        if (rate) checkout = this.ledger.updateCheckout(checkout.id, { shipping: { handle: rate.handle, title: rate.title, amount: rate.price.amount } });
      }
    }
    if (!checkout.contact || !checkout.address) { res.writeHead(303, { Location: `/checkout/${checkout.id}` }); return res.end(); }
    if (!checkout.shipping?.handle) {
      return sendHtml(res, 400, renderCheckoutForm(brand, checkout, null, this.formOptions({ errors: ['No shipping method is available for this address. Please check the PIN code and state.'] })));
    }

    // Create (or reuse) the draft order: Shopify is the source of truth for the amount.
    let draft = null;
    if (checkout.draftGid) {
      try { draft = await this.shopify.getDraft(checkout.draftGid); } catch (err) { this.log(`getDraft failed: ${err.message}`); }
      if (draft?.order) { // already completed elsewhere
        checkout = this.ledger.updateCheckout(checkout.id, { status: 'completed', orderGid: draft.order.orderGid, orderId: draft.order.orderId, orderName: draft.order.orderName, statusPageUrl: draft.order.statusPageUrl });
        res.writeHead(302, { Location: draft.order.statusPageUrl || this.config.storeUrl }); return res.end();
      }
    }
    if (!draft) {
      try {
        draft = await this.shopify.createDraft({
          ...this.draftInputFor(checkout),
          tags: ['youpi-upi', 'pay-first'],
          note: `UPI pay-first checkout ${checkout.id}`,
          reserveInventoryUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          customAttributes: [{ key: 'youpi_checkout', value: checkout.id }]
        });
      } catch (err) {
        this.log(`createDraft failed for ${checkout.id}: ${err.message}`);
        return sendHtml(res, 502, renderCheckoutMessage(brand, 'Checkout unavailable', 'We could not create your order right now. Please try again in a moment.', { link: `/checkout/${checkout.id}`, linkText: 'Try again' }));
      }
      checkout = this.ledger.updateCheckout(checkout.id, { draftGid: draft.draftGid, draftId: draft.draftId, draftName: draft.draftName, totalPaise: draft.totalPaise, currency: draft.currency, status: 'draft' });
    }
    if (draft.currency !== 'INR' || draft.totalPaise <= 0) {
      return sendHtml(res, 409, renderCheckoutMessage(brand, 'Payment not available', 'UPI payments are only available for orders in INR with a positive total.'));
    }

    let payment;
    try {
      payment = await this.youpi.createPayment({
        orderId: `${DRAFT_ID_PREFIX}${draft.draftId}`,
        amount: toRupeesString(draft.totalPaise),
        currency: 'INR',
        returnUrl: this.config.publicUrl ? `${this.config.publicUrl}/checkout/${checkout.id}/return` : undefined,
        // The bridge collected and validated the buyer's identity itself, so it vouches for them:
        // the gateway issues a customer session and the hosted checkout skips the WhatsApp OTP.
        customer: checkout.contact?.phone ? {
          phoneNumber: checkout.contact.phone,
          fullName: `${checkout.address.firstName} ${checkout.address.lastName}`.trim(),
          email: checkout.contact.email || undefined,
          verified: true
        } : undefined,
        metadata: { source: 'shopify-pay-first', shop: this.config.shopDomain, checkoutId: checkout.id, draftGid: draft.draftGid, draftName: draft.draftName }
      });
    } catch (err) {
      this.log(`createPayment failed for ${checkout.id}: ${err.message}`);
      if (/OBSERVERS_UNHEALTHY/.test(err.message)) {
        return sendHtml(res, 503, renderCheckoutMessage(brand, 'UPI payments paused', 'UPI payment is temporarily paused while the payment system reconnects. Please try again in a minute.', { link: `/checkout/${checkout.id}/pay`, linkText: 'Try again' }));
      }
      return sendHtml(res, 502, renderCheckoutMessage(brand, 'Payment unavailable', 'We could not start the UPI payment right now. Please try again shortly.', { link: `/checkout/${checkout.id}/pay`, linkText: 'Try again' }));
    }
    this.ledger.updateCheckout(checkout.id, { youpiPaymentId: payment.paymentId, youpiStatus: payment.status, status: 'awaiting_payment' });
    // `back` = where the payment page's Back arrow goes (the product/cart page the buyer came from).
    const backUrl = checkout.returnTo || this.config.storeUrl || '';
    const frag = [payment.customerToken ? `ct=${encodeURIComponent(payment.customerToken)}` : null, backUrl ? `back=${encodeURIComponent(backUrl)}` : null].filter(Boolean).join('&');
    const checkoutUrl = frag ? `${payment.checkoutUrl}#${frag}` : payment.checkoutUrl;
    res.writeHead(302, { Location: checkoutUrl, 'Cache-Control': 'no-store' });
    res.end();
  }

  /**
   * Gateway return page. Whenever the order is not confirmed yet the customer can claim "I have paid"
   * with their UTR (see handleCheckoutClaim): the waiting page carries the form below the spinner, a
   * final failure / expiry / cancel shows it as the main page (with "Try paying again"), and the
   * review page keeps its message with the form underneath. `?claim=1` always opens the claim form.
   */
  async handleCheckoutReturn(req, res, checkout, { forceClaim = false } = {}) {
    const brand = this.config.brandName;
    const status = effectiveCheckoutStatus(checkout);
    const placed = this.placedOrderUrl(checkout);
    if (placed) { res.writeHead(302, { Location: placed, 'Cache-Control': 'no-store' }); return res.end(); }
    const canClaim = Boolean(checkout.draftGid && checkout.draftId);
    const claimOpts = { retryLink: `/checkout/${checkout.id}/pay`, storeUrl: this.config.storeUrl, pollCheckoutId: checkout.id, logoUrl: this.config.brandLogoUrl };
    if (forceClaim) {
      if (!canClaim) { res.writeHead(303, { Location: `/checkout/${checkout.id}` }); return res.end(); }
      const from = String(new URL(req.url, 'http://x').searchParams.get('from') || '');
      const total = checkout.totalPaise != null ? ` of ₹${toRupeesString(checkout.totalPaise)}` : '';
      const intro = from === 'done'
        ? `Thanks! We haven't received the bank's confirmation yet. Enter the UPI transaction ID from your payment app and we'll place your order right away${total ? ` for the payment${total}` : ''}. If the payment didn't go through, you can try again below.`
        : from === 'expired'
          ? `The payment window closed. If you already paid${total}, enter the UPI transaction ID from your payment app and we'll place your order right away. Otherwise, try paying again below.`
          : null;
      return sendHtml(res, 200, renderClaimPage(brand, checkout, { ...claimOpts, ...(intro ? { intro } : {}) }));
    }
    if (status === 'review') {
      return sendHtml(res, 200, renderCheckoutMessage(brand, 'Payment under review', `We received a payment that needs a quick manual check. We'll email ${checkout.contact?.email || 'you'} as soon as your order is confirmed. Reference ${checkout.draftName || checkout.id}.`, {
        link: this.config.storeUrl, linkText: 'Back to store',
        extra: canClaim ? claimFormCard(checkout, { heading: 'Did you already pay?', intro: 'If the money has left your account, enter the UPI transaction ID from your payment app and we will place your order now and verify it against the bank statement.' }) : ''
      }));
    }
    if (status === 'failed') {
      if (!canClaim) {
        return sendHtml(res, 200, renderCheckoutMessage(brand, 'Payment not completed', 'The UPI payment was not completed. No order has been placed and nothing was charged.', { link: `/checkout/${checkout.id}/pay`, linkText: 'Try paying again', pollCheckoutId: checkout.id }));
      }
      return sendHtml(res, 200, renderClaimPage(brand, checkout, {
        ...claimOpts,
        intro: `The UPI payment was not confirmed, so no order has been placed yet. If the money did leave your account${checkout.totalPaise != null ? ` (₹${toRupeesString(checkout.totalPaise)})` : ''}, enter the UPI transaction ID from your payment app and we'll place your order right away and verify it against the bank statement. Otherwise, try paying again below.`
      }));
    }
    if (status !== 'awaiting_payment') { res.writeHead(303, { Location: `/checkout/${checkout.id}` }); return res.end(); }
    sendHtml(res, 200, renderWaiting(brand, checkout, {
      storeUrl: this.config.storeUrl, pixelId: this.config.metaPixelId, logoUrl: this.config.brandLogoUrl,
      extra: canClaim ? claimFormCard(checkout, { heading: 'Did you already pay?', intro: 'Paid but still waiting? Enter the UPI transaction ID from your payment app and we will place your order now and confirm it against the bank statement.' }) : ''
    }));
  }

  async handleCheckoutStatus(req, res, checkout) {
    sendJson(res, 200, {
      status: effectiveCheckoutStatus(checkout),
      redirect: this.placedOrderUrl(checkout),
      orderName: checkout.orderName || null
    });
  }

  /** GET /checkout/:id/claim — the "I have paid" form, also reachable straight from the gateway payment page. */
  async handleCheckoutClaimForm(req, res, checkout) {
    return this.handleCheckoutReturn(req, res, checkout, { forceClaim: true });
  }

  /**
   * POST /checkout/:id/claim (form field or JSON `utr`): completes the draft into an order with payment
   * pending, tagged for merchant verification. The paid_claims lock is shared with the webhook path so the
   * draft can only ever be completed once; the gateway session is left open so the bank alert can still
   * arrive and flip the order to paid (see handleDraftOutcome).
   */
  async handleCheckoutClaim(req, res, checkout) {
    const brand = this.config.brandName;
    const raw = await readBody(req);
    if (raw === null) return sendJson(res, 413, { error: 'Payload too large' });
    const ct = String(req.headers['content-type'] || '');
    const wantsJson = ct.includes('application/json');
    let utrRaw = '';
    if (wantsJson) {
      try { utrRaw = String(JSON.parse(raw || '{}').utr ?? ''); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    } else {
      utrRaw = new URLSearchParams(raw || '').get('utr') || '';
    }
    const utr = normalizeUtr(utrRaw);
    const claimOpts = { retryLink: `/checkout/${checkout.id}/pay`, storeUrl: this.config.storeUrl };
    const fail = (httpStatus, error, code) => wantsJson
      ? sendJson(res, httpStatus, { error, code })
      : sendHtml(res, httpStatus, renderClaimPage(brand, checkout, { ...claimOpts, error, utr: utrRaw.trim() }));
    const redirectPlaced = (co) => {
      const target = this.placedOrderUrl(co) || `/checkout/${co.id}/return`;
      if (wantsJson) return sendJson(res, 200, { status: 'completed', redirect: target, orderName: co.orderName || null });
      res.writeHead(303, { Location: target, 'Cache-Control': 'no-store' }); return res.end();
    };

    if (ORDER_PLACED_STATUSES.has(checkout.status)) return redirectPlaced(checkout);
    if (!checkout.draftGid || !checkout.draftId) {
      if (wantsJson) return sendJson(res, 409, { error: 'Checkout has no draft order yet', code: 'NO_DRAFT' });
      res.writeHead(303, { Location: `/checkout/${checkout.id}` }); return res.end();
    }
    if (!UTR_PATTERN.test(utr)) return fail(400, UTR_INVALID_MESSAGE, 'UTR_INVALID');
    const existing = this.ledger.findUtrClaim(utr);
    if (existing && existing.checkoutId !== checkout.id) return fail(409, UTR_DUPLICATE_MESSAGE, 'UTR_DUPLICATE');
    if (!this.shopify.enabled) return fail(503, 'We could not record your payment right now. Please try again in a moment.', 'SHOPIFY_DISABLED');

    // Same once-only lock as the webhook path: whoever holds it completes the draft.
    if (!this.ledger.claimPaid(`draft:${checkout.draftId}`, null, 'CUSTOMER_UTR_CLAIM', utr)) {
      const fresh = this.ledger.findCheckout(checkout.id) || checkout;
      if (ORDER_PLACED_STATUSES.has(fresh.status)) return redirectPlaced(fresh);
      // The webhook path is completing it right now: the waiting page will follow it to the order.
      if (wantsJson) return sendJson(res, 202, { status: 'awaiting_payment', redirect: null, orderName: null });
      return sendHtml(res, 200, renderWaiting(brand, fresh, this.formOptions()));
    }

    let placed;
    try {
      placed = await this.placePendingOrder(checkout, { utr, utrRaw, source: 'CUSTOMER_UTR_CLAIM' });
    } catch (err) {
      return fail(502, 'We could not record your payment right now. Please try again in a moment.', 'SHOPIFY_ERROR');
    }
    checkout = placed.checkout;
    const order = placed.order;
    if (wantsJson) return sendJson(res, 200, { status: 'completed', redirect: this.placedOrderUrl(checkout), orderName: order.orderName, claimed: true });
    // The waiting page polls /status, fires the Purchase pixel and redirects to the order status page.
    return sendHtml(res, 200, renderWaiting(brand, checkout, this.formOptions()));
  }

  /**
   * Places the draft as a real Shopify order with payment pending, for a customer who says they
   * paid: either with a UTR (`CUSTOMER_UTR_CLAIM`) or just by pressing "Payment Done" on the
   * gateway page (`CUSTOMER_PAYMENT_DONE`). The merchant verifies against the bank; a later bank
   * alert marks it paid automatically (verifyClaimedCheckout). Caller must hold the draft lock.
   */
  async placePendingOrder(checkout, { utr = null, utrRaw = '', source = 'CUSTOMER_UTR_CLAIM' } = {}) {
    let order;
    try {
      const completed = await this.shopify.completeDraft(checkout.draftGid, { paymentPending: true });
      order = completed?.order;
      if (!order) throw new Error('draftOrderComplete returned no order');
    } catch (err) {
      this.ledger.releasePaidClaim(`draft:${checkout.draftId}`);
      this.log(`${source}: draftOrderComplete failed for ${checkout.draftName || checkout.id}: ${err.message}`);
      this.ledger.updateCheckout(checkout.id, { lastError: err.message });
      throw err;
    }

    const now = new Date().toISOString();
    checkout = this.ledger.updateCheckout(checkout.id, {
      status: 'claimed', youpiStatus: source, claimedUtr: utr || null,
      orderGid: order.orderGid, orderId: order.orderId, orderName: order.orderName, statusPageUrl: order.statusPageUrl
    });
    this.ledger.upsertOrder({
      orderId: order.orderId, orderGid: order.orderGid, orderNumber: Number(String(order.orderName).replace(/[^0-9]/g, '')) || 0, orderName: order.orderName,
      totalPaise: checkout.totalPaise, currency: 'INR', financialStatus: 'pending', gateway: 'youpi-pay-first',
      statusUrl: order.statusPageUrl, email: checkout.contact?.email || null, phone: checkout.contact?.phone || null
    });
    if (utr) {
      try {
        this.ledger.recordUtrClaim({ checkoutId: checkout.id, utr: (utrRaw || '').trim() || utr, utrNorm: utr, orderGid: order.orderGid, orderName: order.orderName });
      } catch (err) {
        this.log(`${source}: could not record UTR ${utr} for ${order.orderName}: ${err.message}`);
      }
    }
    // Merchant-facing markers; the order itself already exists, so a tagging failure must not fail the claim.
    const tags = utr
      ? ['youpi-claimed', 'utr-unverified', 'youpi-needs-review', `upi-utr-${utr}`]
      : ['youpi-claimed', 'payment-done-no-utr', 'utr-unverified', 'youpi-needs-review'];
    try {
      await this.safeTag(order.orderGid, tags, { event: source, utr: utr || null, checkoutId: checkout.id, draftName: checkout.draftName, amountPaise: checkout.totalPaise, receivedAt: now });
      if (utr) await this.shopify.setMetafield(order.orderGid, 'claimed_utr', utr);
    } catch (err) {
      this.log(`${source}: tagging ${order.orderName} failed: ${err.message}`);
      this.ledger.updateCheckout(checkout.id, { lastError: `claim tags: ${err.message}` });
    }
    this.log(`${source}: ${checkout.draftName} placed as ${order.orderName} with payment pending${utr ? ` (UTR ${utr})` : ' (no UTR; customer pressed Payment Done)'}.`);
    return { order, checkout };
  }

  /** Gateway outcome for a pay-first checkout (orderId "shopify-draft-<id>"). */
  async handleDraftOutcome(res, checkout, { eventName, deliveryId, utr, method, settlementState, event }) {
    const eventAmountPaise = Number(event.amountPaise);
    const amountMatches = Number.isFinite(eventAmountPaise) && checkout.totalPaise != null && eventAmountPaise === checkout.totalPaise;
    const currencyOk = String(event.currency || 'INR').toUpperCase() === 'INR';
    const paymentMatches = !checkout.youpiPaymentId || !event.paymentId || checkout.youpiPaymentId === event.paymentId;
    const done = (body) => { if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, checkout.draftId); return sendJson(res, 200, body); };

    try {
      if (RETRYABLE_OUTCOMES.has(eventName)) {
        const sameSession = !event.paymentId || !checkout.youpiPaymentId || event.paymentId === checkout.youpiPaymentId;
        // No order is placed automatically: the payment page sends the customer to the transaction-ID
        // page (/claim) instead, and the order is placed when they enter it. `customerClaimedPaid`
        // is kept on the ledger so the merchant can see who pressed "Payment Done".
        if (checkout.status === 'awaiting_payment' && sameSession) {
          this.ledger.updateCheckout(checkout.id, { status: 'failed', youpiStatus: event.customerClaimedPaid === true ? `${eventName}_AFTER_PAYMENT_DONE` : eventName, youpiPaymentId: null });
        }
        return done({ received: true, outcome: eventName, completed: false });
      }
      if (checkout.status === 'claimed' && checkout.orderGid) {
        // Order exists with payment pending from a customer UTR claim: bank evidence verifies (or disputes) it.
        return done(await this.verifyClaimedCheckout(checkout, { eventName, deliveryId, utr, method, settlementState, event, amountMatches, currencyOk }));
      }
      if (checkout.status === 'completed') {
        // Already an order: RECONCILED after OBSERVED_SUCCESS just adds the tag.
        if (eventName === 'RECONCILED' && checkout.orderGid) await this.safeTag(checkout.orderGid, ['youpi-reconciled'], { event: eventName, utr, deliveryId, receivedAt: new Date().toISOString() });
        return done({ received: true, outcome: eventName, completed: true, duplicateOrder: true });
      }
      if (!amountMatches || !currencyOk || !paymentMatches) {
        this.log(`Pay-first integrity mismatch on ${checkout.draftName}: amount ${eventAmountPaise} vs ${checkout.totalPaise}, currency ok=${currencyOk}, payment ok=${paymentMatches}`);
        this.ledger.updateCheckout(checkout.id, { status: 'review', youpiStatus: `${eventName}_MISMATCH`, youpiUtr: utr || null, lastError: 'amount/currency/session mismatch' });
        return done({ received: true, outcome: eventName, completed: false, flagged: 'mismatch' });
      }
      if (eventName === 'MANUAL_REVIEW') {
        this.ledger.updateCheckout(checkout.id, { status: 'review', youpiStatus: eventName, youpiUtr: utr || null });
        return done({ received: true, outcome: eventName, completed: false });
      }
      const isUpiEvidence = method === 'UPI' && (eventName === 'OBSERVED_SUCCESS' || eventName === 'RECONCILED');
      if (!isUpiEvidence || !this.config.completeDraftOn.includes(eventName)) {
        this.ledger.updateCheckout(checkout.id, { youpiStatus: eventName, youpiUtr: utr || null });
        return done({ received: true, outcome: eventName, completed: false });
      }

      // Complete exactly once: the paid_claims row is the lock, keyed by the draft id.
      if (!this.ledger.claimPaid(`draft:${checkout.draftId}`, deliveryId, eventName, utr)) {
        return done({ received: true, outcome: eventName, completed: false, duplicate: true });
      }
      let completed;
      try {
        completed = await this.shopify.completeDraft(checkout.draftGid);
      } catch (err) {
        this.ledger.releasePaidClaim(`draft:${checkout.draftId}`);
        throw err;
      }
      const order = completed?.order;
      if (!order) throw new Error('draftOrderComplete returned no order');
      this.ledger.updateCheckout(checkout.id, {
        status: 'completed', youpiStatus: eventName, youpiUtr: utr || null,
        orderGid: order.orderGid, orderId: order.orderId, orderName: order.orderName, statusPageUrl: order.statusPageUrl
      });
      this.ledger.upsertOrder({
        orderId: order.orderId, orderGid: order.orderGid, orderNumber: Number(String(order.orderName).replace(/[^0-9]/g, '')) || 0, orderName: order.orderName,
        totalPaise: checkout.totalPaise, currency: 'INR', financialStatus: order.financialStatus || 'paid', gateway: 'youpi-pay-first',
        statusUrl: order.statusPageUrl, email: checkout.contact?.email || null, phone: checkout.contact?.phone || null
      });
      this.ledger.claimPaid(order.orderId, deliveryId, eventName, utr);
      const tags = [eventName === 'RECONCILED' ? 'youpi-reconciled' : 'youpi-observed'];
      if (utr) tags.push(`upi-utr-${utr}`);
      await this.safeTag(order.orderGid, tags, { event: eventName, settlementState, method, utr, paymentId: event.paymentId || null, amount: event.amount || null, deliveryId, receivedAt: new Date().toISOString() });
      this.log(`Pay-first: ${checkout.draftName} completed as ${order.orderName} (${eventName}${utr ? `, UTR ${utr}` : ''}).`);
      return done({ received: true, outcome: eventName, completed: true, orderName: order.orderName });
    } catch (err) {
      this.log(`Pay-first Shopify update failed for ${checkout.draftName || checkout.id}: ${err.message}`);
      this.ledger.updateCheckout(checkout.id, { lastError: err.message });
      return sendJson(res, 502, { error: 'Shopify update failed; retry later' });
    }
  }

  /**
   * Bank evidence for a checkout the customer already claimed with a UTR. A UPI OBSERVED_SUCCESS /
   * RECONCILED for the draft amount marks the pending order paid and swaps the review tags for
   * `utr-verified`; a webhook UTR that differs from the claimed one only tags `utr-mismatch` so the
   * merchant checks the statement. Throws on Shopify failure so the gateway retries the delivery.
   */
  async verifyClaimedCheckout(checkout, { eventName, deliveryId, utr, method, settlementState, event, amountMatches, currencyOk }) {
    const base = { received: true, outcome: eventName, completed: true, claimed: true };
    const eventRecord = { event: eventName, settlementState, method, utr, paymentId: event.paymentId || null, amount: event.amount || null, claimedUtr: checkout.claimedUtr || null, deliveryId, receivedAt: new Date().toISOString() };
    const isUpiEvidence = method === 'UPI' && (eventName === 'OBSERVED_SUCCESS' || eventName === 'RECONCILED');
    if (!isUpiEvidence) return { ...base, verified: false };
    if (!amountMatches || !currencyOk) {
      this.log(`UTR claim ${checkout.orderName}: bank evidence amount/currency mismatch (${event.amountPaise} vs ${checkout.totalPaise})`);
      await this.safeTag(checkout.orderGid, ['youpi-mismatch', 'youpi-needs-review'], { ...eventRecord, expectedAmountPaise: checkout.totalPaise });
      return { ...base, verified: false, flagged: 'mismatch' };
    }
    const webhookUtr = normalizeUtr(utr);
    if (webhookUtr && checkout.claimedUtr && webhookUtr !== checkout.claimedUtr) {
      this.log(`UTR claim ${checkout.orderName}: bank UTR ${webhookUtr} differs from claimed ${checkout.claimedUtr}`);
      await this.safeTag(checkout.orderGid, ['utr-mismatch', `upi-utr-${webhookUtr}`], eventRecord);
      this.ledger.updateCheckout(checkout.id, { youpiStatus: `${eventName}_UTR_MISMATCH`, youpiUtr: webhookUtr });
      return { ...base, verified: false, flagged: 'utr-mismatch' };
    }
    // Mark paid exactly once (the order-level claim); a later RECONCILED only adds its tag.
    if (this.ledger.claimPaid(checkout.orderId, deliveryId, eventName, utr)) {
      try {
        await this.shopify.markAsPaid(checkout.orderGid);
      } catch (err) {
        this.ledger.releasePaidClaim(checkout.orderId);
        throw err;
      }
      this.ledger.setFinancialStatus(checkout.orderId, 'paid');
      this.ledger.updateCheckout(checkout.id, { status: 'completed', youpiStatus: eventName, youpiUtr: utr || checkout.claimedUtr || null });
      if (checkout.claimedUtr) this.ledger.markUtrClaimVerified(checkout.claimedUtr);
      try { await this.shopify.removeTags(checkout.orderGid, ['utr-unverified', 'youpi-needs-review']); } catch (err) { this.log(`tagsRemove skipped on ${checkout.orderName}: ${err.message}`); }
      await this.safeTag(checkout.orderGid, ['utr-verified', eventName === 'RECONCILED' ? 'youpi-reconciled' : 'youpi-observed'], eventRecord);
      this.log(`UTR claim ${checkout.orderName} verified by ${eventName}${utr ? ` (UTR ${utr})` : ''}: marked paid.`);
      return { ...base, verified: true, markedPaid: true, orderName: checkout.orderName };
    }
    if (eventName === 'RECONCILED') await this.safeTag(checkout.orderGid, ['youpi-reconciled'], eventRecord);
    return { ...base, verified: true, markedPaid: false, duplicateOrder: true };
  }

  // ---------------------------------------------------------------------------
  // Shopify -> bridge: orders/create, orders/updated, orders/paid, orders/cancelled
  // ---------------------------------------------------------------------------
  async handleShopifyWebhook(req, res) {
    const raw = await readBody(req, 'buffer');
    if (raw === null) return sendJson(res, 413, { error: 'Payload too large' });

    const hmacHeader = String(req.headers['x-shopify-hmac-sha256'] || '');
    const topicHeader = String(req.headers['x-shopify-topic'] || 'orders/create');
    if (!this.config.webhookSecret || !verifyShopifyHmac(raw, hmacHeader, this.config.webhookSecret)) {
      this.log(`Shopify webhook ${topicHeader} REJECTED: signature does not match SHOPIFY_WEBHOOK_SECRET (test=${req.headers['x-shopify-test'] || 'false'})`);
      return sendJson(res, 401, { error: 'Invalid Shopify webhook signature' });
    }
    this.log(`Shopify webhook ${topicHeader} signature OK (test=${req.headers['x-shopify-test'] || 'false'})`);
    const shopHeader = String(req.headers['x-shopify-shop-domain'] || '').toLowerCase();
    if (this.config.shopDomain && shopHeader && shopHeader !== this.config.shopDomain) {
      return sendJson(res, 403, { error: 'Webhook is for a different shop' });
    }

    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    const topic = String(req.headers['x-shopify-topic'] || 'orders/create');

    let order;
    try { order = normalizeWebhookOrder(payload); } catch (err) { return sendJson(res, 400, { error: `Unrecognized order payload: ${err.message}` }); }
    if (!order.orderId || !order.orderNumber) return sendJson(res, 400, { error: 'Payload is missing order id / number' });

    if (topic === 'orders/create') {
      if (order.financialStatus !== 'pending') {
        return sendJson(res, 200, { received: true, tracked: false, reason: `financial_status=${order.financialStatus}` });
      }
      if (!this.gatewayMatches(order.gateway)) {
        return sendJson(res, 200, { received: true, tracked: false, reason: `gateway=${order.gateway || 'unknown'}` });
      }
      this.ledger.upsertOrder(order);
      const payUrl = this.config.publicUrl ? `${this.config.publicUrl}/pay/${order.orderNumber}` : `/pay/${order.orderNumber}`;
      this.log(`Tracking ${order.orderName} (${toRupeesString(order.totalPaise)} ${order.currency}) -> ${payUrl}`);
      return sendJson(res, 200, { received: true, tracked: true, payUrl });
    }

    // Any later lifecycle topic only refreshes what we already know.
    const existing = this.ledger.findOrder(order.orderId);
    if (existing) {
      this.ledger.setFinancialStatus(order.orderId, order.financialStatus || existing.financialStatus);
      if (topic === 'orders/paid' || PAID_STATUSES.has(order.financialStatus)) {
        this.ledger.claimPaid(order.orderId, null, `shopify:${topic}`, null);
      }
    }
    return sendJson(res, 200, { received: true, tracked: Boolean(existing), topic });
  }

  gatewayMatches(gatewayField) {
    const names = String(gatewayField || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (names.length === 0) return this.config.gatewayNames.includes('*');
    if (this.config.gatewayNames.includes('*')) return true;
    return names.some(n => this.config.gatewayNames.some(allowed => n === allowed || n.includes(allowed)));
  }

  // ---------------------------------------------------------------------------
  // YOUPI -> bridge: signed lifecycle webhooks
  // ---------------------------------------------------------------------------
  async handleYoupiWebhook(req, res) {
    const rawBuf = await readBody(req, 'buffer');
    if (rawBuf === null) return sendJson(res, 413, { error: 'Payload too large' });
    const rawBody = rawBuf.toString('utf8');

    const signature = String(req.headers['x-gateway-signature'] || '');
    const deliveryId = String(req.headers['x-gateway-delivery-id'] || '');
    const timestamp = String(req.headers['x-gateway-timestamp'] || '');

    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > YOUPI_WEBHOOK_MAX_SKEW_MS) {
      return sendJson(res, 401, { error: 'Webhook timestamp missing or outside the accepted window.' });
    }

    let event;
    try {
      // Signature is verified over the RAW body, before any JSON parsing.
      event = this.youpi.verifyWebhook(rawBody, signature, timestamp, { toleranceMs: YOUPI_WEBHOOK_MAX_SKEW_MS, allowUnsignedTimestampHeader: true });
    } catch (err) {
      this.log('YOUPI webhook rejected:', err.message);
      return sendJson(res, 401, { error: 'Invalid webhook signature' });
    }

    const eventName = String(event.event || event.status || '').toUpperCase();
    const gatewayOrderId = String(event.orderId || '');
    const shopifyOrderId = gatewayOrderId.startsWith(ORDER_ID_PREFIX)
      ? gatewayOrderId.slice(ORDER_ID_PREFIX.length)
      : String(event.metadata?.shopifyOrderId || '');
    const settlementState = String(event.settlementState || '').toUpperCase();
    const method = String(event.method || 'UPI').toUpperCase();
    const utr = String(event.utr || '');

    if (deliveryId && this.ledger.receiptSeen(deliveryId)) {
      return sendJson(res, 200, { received: true, duplicate: true });
    }

    if (gatewayOrderId.startsWith(DRAFT_ID_PREFIX)) {
      const checkout = this.ledger.findCheckoutByDraftId(gatewayOrderId.slice(DRAFT_ID_PREFIX.length));
      if (!checkout) {
        this.log(`Webhook ${eventName} for unknown pay-first draft "${gatewayOrderId}"`);
        if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, null);
        return sendJson(res, 200, { received: true, tracked: false });
      }
      return this.handleDraftOutcome(res, checkout, { eventName, deliveryId, utr, method, settlementState, event });
    }

    const order = shopifyOrderId ? this.ledger.findOrder(shopifyOrderId) : null;
    if (!order) {
      this.log(`Webhook ${eventName} for unknown order "${gatewayOrderId}" (delivery ${deliveryId || 'n/a'})`);
      if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, null);
      return sendJson(res, 200, { received: true, tracked: false });
    }

    const eventRecord = {
      event: eventName,
      settlementState,
      method,
      utr,
      paymentId: event.paymentId || null,
      amount: event.amount || null,
      deliveryId: deliveryId || null,
      receivedAt: new Date().toISOString()
    };

    // Integrity checks happen before any Shopify write.
    const eventAmountPaise = Number(event.amountPaise);
    const amountMatches = Number.isFinite(eventAmountPaise) && eventAmountPaise === order.totalPaise;
    const currencyOk = String(event.currency || 'INR').toUpperCase() === 'INR';
    const paymentMatches = !order.youpiPaymentId || !event.paymentId || order.youpiPaymentId === event.paymentId;

    try {
      if (RETRYABLE_OUTCOMES.has(eventName)) {
        this.ledger.recordOutcome(order.orderId, eventName, null);
        this.ledger.attachPayment(order.orderId, null, eventName); // allow a fresh attempt from /pay
        await this.safeTag(order.orderGid, [`youpi-${eventName.toLowerCase()}`], eventRecord);
        if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, order.orderId);
        return sendJson(res, 200, { received: true, outcome: eventName, markedPaid: false });
      }

      if (!amountMatches || !currencyOk || !paymentMatches) {
        this.log(`Integrity mismatch on ${order.orderName}: amount ${eventAmountPaise} vs ${order.totalPaise}, currency ok=${currencyOk}, payment ok=${paymentMatches}`);
        this.ledger.recordOutcome(order.orderId, `${eventName}_MISMATCH`, utr);
        await this.safeTag(order.orderGid, ['youpi-mismatch', 'youpi-needs-review'], { ...eventRecord, expectedAmountPaise: order.totalPaise });
        if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, order.orderId);
        return sendJson(res, 200, { received: true, outcome: eventName, markedPaid: false, flagged: 'mismatch' });
      }

      if (eventName === 'MANUAL_REVIEW') {
        this.ledger.recordOutcome(order.orderId, eventName, utr);
        await this.safeTag(order.orderGid, ['youpi-manual-review', 'youpi-needs-review'], eventRecord);
        if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, order.orderId);
        return sendJson(res, 200, { received: true, outcome: eventName, markedPaid: false });
      }

      const isUpiEvidence = method === 'UPI' && (eventName === 'OBSERVED_SUCCESS' || eventName === 'RECONCILED');
      if (!isUpiEvidence) {
        // e.g. SUCCESS for COD/counter flows: not a bank settlement, never marks a Shopify order paid.
        this.ledger.recordOutcome(order.orderId, eventName, utr);
        await this.safeTag(order.orderGid, [`youpi-${eventName.toLowerCase()}`], eventRecord);
        if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, order.orderId);
        return sendJson(res, 200, { received: true, outcome: eventName, markedPaid: false });
      }

      this.ledger.recordOutcome(order.orderId, eventName, utr);
      const tags = [eventName === 'RECONCILED' ? 'youpi-reconciled' : 'youpi-observed'];
      if (utr) tags.push(`upi-utr-${utr}`);
      await this.safeTag(order.orderGid, tags, eventRecord);

      let markedPaid = false;
      const shouldMarkPaid = this.config.markPaidOn.includes(eventName)
        && (eventName !== 'RECONCILED' || settlementState === 'RECONCILED' || !settlementState);
      if (shouldMarkPaid) {
        if (this.ledger.claimPaid(order.orderId, deliveryId, eventName, utr)) {
          try {
            await this.shopify.markAsPaid(order.orderGid);
            this.ledger.setFinancialStatus(order.orderId, 'paid');
            markedPaid = true;
            this.log(`Marked ${order.orderName} as paid (${eventName}${utr ? `, UTR ${utr}` : ''}).`);
          } catch (err) {
            // Give the claim back so the gateway retry can try again.
            this.ledger.releasePaidClaim(order.orderId);
            throw err;
          }
        } else {
          this.log(`${order.orderName} was already marked paid; ${eventName} recorded only.`);
        }
      }

      if (deliveryId) this.ledger.noteReceipt(deliveryId, eventName, order.orderId);
      return sendJson(res, 200, { received: true, outcome: eventName, markedPaid });
    } catch (err) {
      // A 5xx makes the gateway retry this delivery; the receipt is deliberately not recorded.
      this.log(`Shopify update failed for ${order.orderName}: ${err.message}`);
      return sendJson(res, 502, { error: 'Shopify update failed; retry later' });
    }
  }

  async safeTag(orderGid, tags, eventRecord) {
    if (!this.shopify.enabled) return;
    await this.shopify.addTags(orderGid, tags);
    try { await this.shopify.setLastEventMetafield(orderGid, eventRecord); } catch (err) { this.log(`metafield write skipped: ${err.message}`); }
  }

  close() { this.iosRelay?.stop(); this.ledger.close(); }
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------
export function verifyShopifyHmac(rawBodyBuffer, headerValue, secret) {
  if (!headerValue || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest();
  let presented;
  try { presented = Buffer.from(String(headerValue), 'base64'); } catch { return false; }
  if (presented.length !== expected.length) return false;
  return crypto.timingSafeEqual(presented, expected);
}

export function parseOrderNumber(ref) {
  const digits = String(ref || '').trim().replace(/^#/, '');
  if (!/^\d{1,12}$/.test(digits)) return null;
  const n = Number(digits);
  return n > 0 ? n : null;
}

function readBody(req, mode = 'text') {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return resolve(null);
      const buf = Buffer.concat(chunks);
      resolve(mode === 'buffer' ? buf : buf.toString('utf8'));
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
  res.end(html);
}
