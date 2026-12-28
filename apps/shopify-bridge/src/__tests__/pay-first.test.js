import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { ShopifyBridgeServer } from '../server.js';
import { BridgeLedger } from '../ledger.js';

const YOUPI_SECRET = 'youpi_test_webhook_secret';
const SHOP = 'example-test.myshopify.com';

function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}
const readJson = (req) => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b ? JSON.parse(b) : {})); });
function youpiHeaders(body, { event = 'OBSERVED_SUCCESS', deliveryId = crypto.randomUUID(), timestamp = Date.now() } = {}) {
  const sig = crypto.createHmac('sha256', YOUPI_SECRET).update(body, 'utf8').digest('hex');
  const sig2 = crypto.createHmac('sha256', YOUPI_SECRET).update(`${timestamp}.${body}`, 'utf8').digest('hex');
  return { 'Content-Type': 'application/json', 'X-Gateway-Event': event, 'X-Gateway-Signature': `sha256=${sig}`, 'X-Gateway-Signature-V2': `sha256=${sig2}`, 'X-Gateway-Delivery-Id': deliveryId, 'X-Gateway-Timestamp': String(timestamp) };
}
const money = (a) => ({ shopMoney: { amount: a, currencyCode: 'INR' } });

describe('Pay-first checkout', () => {
  let paymentApi, shopifyApi, bridge, bridgeServer, bridgeUrl;
  const shopifyCalls = [];
  const paymentRequests = [];
  let draftCompleted = false;

  before(async () => {
    paymentApi = await startMock(async (req, res) => {
      const body = await readJson(req);
      paymentRequests.push({ headers: req.headers, body });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      const vouched = body.customer && body.customer.verified === true;
      res.end(JSON.stringify({ paymentId: 'pay_pf_1', orderId: body.orderId, amount: body.amount, amountPaise: '59900', currency: 'INR', status: 'INITIATED', checkoutUrl: 'http://localhost:7000/checkout/pay_pf_1', ...(vouched ? { customerToken: 'cst_vouched_token', customerVerified: true } : {}) }));
    });
    shopifyApi = await startMock(async (req, res) => {
      const body = await readJson(req);
      const q = body.query || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (q.includes('draftOrderCalculate')) {
        shopifyCalls.push({ op: 'calc', input: body.variables.input });
        const input = body.variables.input;
        const withShip = Boolean(input.shippingLine);
        return res.end(JSON.stringify({ data: { draftOrderCalculate: { calculatedDraftOrder: {
          currencyCode: 'INR', taxesIncluded: true,
          lineItems: [{ title: 'T3 Power Bank', variantTitle: 'Orange', quantity: 1, requiresShipping: true, originalUnitPriceSet: money('599.00'), discountedTotalSet: money('599.00'), image: null }],
          availableShippingRates: input.shippingAddress ? [{ handle: 'shopify-Free%20Shipping-0.00', title: 'Free Shipping', price: { amount: '0.0', currencyCode: 'INR' } }] : [],
          shippingLine: withShip ? { title: 'Free Shipping' } : null,
          subtotalPriceSet: money('599.00'), totalShippingPriceSet: money('0.00'), totalTaxSet: money('91.37'), totalDiscountsSet: money('0.00'), totalPriceSet: money('599.00'), warnings: []
        }, userErrors: [] } } }));
      }
      if (q.includes('draftOrderCreate')) {
        shopifyCalls.push({ op: 'create', input: body.variables.input });
        return res.end(JSON.stringify({ data: { draftOrderCreate: { draftOrder: { id: 'gid://shopify/DraftOrder/9001', legacyResourceId: '9001', name: '#D1', status: 'OPEN', totalPriceSet: money('599.00'), order: null }, userErrors: [] } } }));
      }
      if (q.includes('draftOrderComplete')) {
        shopifyCalls.push({ op: 'complete', id: body.variables.id });
        draftCompleted = true;
        return res.end(JSON.stringify({ data: { draftOrderComplete: { draftOrder: { id: 'gid://shopify/DraftOrder/9001', legacyResourceId: '9001', name: '#D1', status: 'COMPLETED', totalPriceSet: money('599.00'), order: { id: 'gid://shopify/Order/5001', legacyResourceId: '5001', name: '#1002', statusPageUrl: 'https://example-test.myshopify.com/1/orders/tok/authenticate?key=k', displayFinancialStatus: 'PAID' } }, userErrors: [] } } }));
      }
      if (q.includes('BridgeDraft(')) {
        return res.end(JSON.stringify({ data: { draftOrder: { id: 'gid://shopify/DraftOrder/9001', legacyResourceId: '9001', name: '#D1', status: draftCompleted ? 'COMPLETED' : 'OPEN', totalPriceSet: money('599.00'), order: null } } }));
      }
      if (q.includes('tagsAdd')) { shopifyCalls.push({ op: 'tags', vars: body.variables }); return res.end(JSON.stringify({ data: { tagsAdd: { userErrors: [] } } })); }
      if (q.includes('metafieldsSet')) { return res.end(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } })); }
      res.end(JSON.stringify({ errors: [{ message: `unexpected: ${q.slice(0, 60)}` }] }));
    });
    bridge = new ShopifyBridgeServer({
      ledger: new BridgeLedger(':memory:'), shopDomain: SHOP, webhookSecret: 'x', adminAccessToken: 'shpat_test', adminApiBase: shopifyApi.url,
      youpiApiUrl: paymentApi.url, youpiMerchantId: 'm', youpiApiKey: 'mk_live_test', youpiWebhookSecret: YOUPI_SECRET,
      publicUrl: 'https://pay.example.com', storeUrl: 'https://example-test.myshopify.com', logger: () => {}
    });
    bridgeServer = bridge.createServer();
    await new Promise(r => bridgeServer.listen(0, '127.0.0.1', r));
    bridgeUrl = `http://127.0.0.1:${bridgeServer.address().port}`;
  });
  after(async () => { await new Promise(r => bridgeServer.close(r)); bridge.close(); paymentApi.server.close(); shopifyApi.server.close(); });

  let checkoutPath;

  test('POST /checkout/start stores the cart and redirects to the checkout form', async () => {
    const cart = JSON.stringify({ token: 't', currency: 'INR', items: [{ variant_id: 53810200183095, quantity: 1, properties: null }] });
    const res = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart, return_to: 'https://example-test.myshopify.com/cart' }).toString() });
    assert.equal(res.status, 303);
    checkoutPath = res.headers.get('location');
    assert.match(checkoutPath, /^\/checkout\/[a-f0-9]{24}$/);
    const form = await fetch(`${bridgeUrl}${checkoutPath}`);
    assert.equal(form.status, 200);
    const html = await form.text();
    assert.match(html, /T3 Power Bank/);
    assert.match(html, /Delivery details/);
    // One "Full name" field, PIN code before the street address, auto-fill script, total on the button.
    assert.match(html, /id="fullName"/);
    assert.ok(html.indexOf('id="zip"') < html.indexOf('id="address1"'), 'PIN code is asked before the street address');
    assert.match(html, /api\.postalpincode\.in/);
    assert.match(html, /Pay ₹[0-9.,]+ with UPI/);
    assert.match(html, /Secure UPI checkout/);
    assert.doesNotMatch(html, /Shipping is calculated for your address/);
  });


  test('empty cart is rejected', async () => {
    const res = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart: JSON.stringify({ items: [] }) }).toString() });
    assert.equal(res.status, 400);
  });

  test('one-page form: validation errors re-render the form (email optional, phone required)', async () => {
    const res = await fetch(`${bridgeUrl}${checkoutPath}/pay`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'bad', phone: '123', firstName: 'A', lastName: '', address1: '', city: '', zip: '12', provinceCode: 'XX' }).toString() });
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.match(html, /valid email address, or leave it blank/);
    assert.match(html, /PIN code/);
    assert.match(html, /Pay (₹[0-9.,]+ )?with UPI/);
    assert.equal(shopifyCalls.filter(c => c.op === 'create').length, 0);
  });

  test('one-page form: details + Pay with UPI picks the cheapest rate, creates the draft and redirects', async () => {
    const res = await fetch(`${bridgeUrl}${checkoutPath}/pay`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'Buyer@Example.com', phone: '98765 43210', firstName: 'Test', lastName: 'Buyer', address1: '12 MG Road', address2: '', city: 'Bengaluru', zip: '560001', provinceCode: 'KA' }).toString() });
    const calcWithAddress = shopifyCalls.find(c => c.op === 'calc' && c.input.shippingAddress);
    assert.equal(calcWithAddress.input.shippingAddress.provinceCode, 'KA');
    assert.equal(calcWithAddress.input.shippingAddress.countryCode, 'IN');
    assert.equal(calcWithAddress.input.email, 'buyer@example.com');
    assert.equal(calcWithAddress.input.phone, '+919876543210');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^http:\/\/localhost:7000\/checkout\/pay_pf_1#ct=cst_vouched_token(&back=.+)?$/);
    assert.equal(paymentRequests[0].body.customer.verified, true, 'bridge vouches for the buyer it identified');
    assert.equal(paymentRequests[0].body.customer.phoneNumber, '+919876543210');
    assert.equal(paymentRequests[0].body.customer.email, 'buyer@example.com');
    const create = shopifyCalls.find(c => c.op === 'create');
    assert.ok(create, 'draftOrderCreate called');
    assert.equal(create.input.lineItems[0].variantId, 'gid://shopify/ProductVariant/53810200183095');
    assert.equal(create.input.shippingLine.shippingRateHandle, 'shopify-Free%20Shipping-0.00');
    assert.deepEqual(create.input.tags, ['youpi-upi', 'pay-first']);
    assert.equal(paymentRequests.length, 1);
    assert.equal(paymentRequests[0].body.orderId, 'shopify-draft-9001');
    assert.equal(paymentRequests[0].body.amount, '599.00');
    assert.match(paymentRequests[0].body.returnUrl, /^https:\/\/pay\.example\.com\/checkout\/[a-f0-9]{24}\/return$/);
    const co = bridge.ledger.findCheckout(checkoutPath.split('/').pop());
    assert.equal(co.status, 'awaiting_payment');
    assert.equal(co.totalPaise, 59900);
  });

  test('return page waits while the payment is pending', async () => {
    const res = await fetch(`${bridgeUrl}${checkoutPath}/return`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Confirming your payment/);
    const st = await (await fetch(`${bridgeUrl}${checkoutPath}/status`)).json();
    assert.equal(st.status, 'awaiting_payment');
    assert.equal(st.redirect, null);
  });

  test('amount mismatch puts the checkout under review without completing', async () => {
    const body = JSON.stringify({ event: 'OBSERVED_SUCCESS', orderId: 'shopify-draft-9001', amountPaise: 10000, amount: '100.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '111111111111', paymentId: 'pay_pf_1' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body), body });
    const json = await res.json();
    assert.equal(json.flagged, 'mismatch');
    assert.equal(shopifyCalls.filter(c => c.op === 'complete').length, 0);
    // put it back to awaiting for the happy path
    bridge.ledger.updateCheckout(checkoutPath.split('/').pop(), { status: 'awaiting_payment' });
  });

  test('OBSERVED_SUCCESS completes the draft into a paid order exactly once and the return page redirects', async () => {
    const body = JSON.stringify({ event: 'OBSERVED_SUCCESS', orderId: 'shopify-draft-9001', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '123456789012', paymentId: 'pay_pf_1' });
    const headers = youpiHeaders(body);
    let res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers, body });
    let json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.completed, true);
    assert.equal(json.orderName, '#1002');
    assert.equal(shopifyCalls.filter(c => c.op === 'complete').length, 1);
    const tagCall = shopifyCalls.find(c => c.op === 'tags');
    assert.deepEqual(tagCall.vars.tags, ['youpi-observed', 'upi-utr-123456789012']);

    // redelivery and a different delivery id both stay idempotent
    res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers, body });
    assert.equal((await res.json()).duplicate, true);
    res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body), body });
    json = await res.json();
    assert.equal(json.duplicateOrder, true);
    assert.equal(shopifyCalls.filter(c => c.op === 'complete').length, 1);

    const st = await (await fetch(`${bridgeUrl}${checkoutPath}/status`)).json();
    assert.equal(st.status, 'completed');
    assert.match(st.redirect, /orders\/tok\/authenticate/);
    const ret = await fetch(`${bridgeUrl}${checkoutPath}/return`, { redirect: 'manual' });
    assert.equal(ret.status, 302);
    assert.match(ret.headers.get('location'), /orders\/tok\/authenticate/);
  });

  test('RECONCILED after completion only tags the order', async () => {
    const body = JSON.stringify({ event: 'RECONCILED', orderId: 'shopify-draft-9001', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'RECONCILED', utr: '123456789012', paymentId: 'pay_pf_1' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'RECONCILED' }), body });
    const json = await res.json();
    assert.equal(json.duplicateOrder, true);
    assert.ok(shopifyCalls.some(c => c.op === 'tags' && c.vars.tags.includes('youpi-reconciled')));
    assert.equal(shopifyCalls.filter(c => c.op === 'complete').length, 1);
  });

  test('email can be left blank', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 53810200183095, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart }).toString() });
    const path = start.headers.get('location');
    const res = await fetch(`${bridgeUrl}${path}/pay`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: '', phone: '9123456789', firstName: 'No', lastName: 'Email', address1: '1 Road', city: 'Delhi', zip: '110001', provinceCode: 'DL' }).toString() });
    assert.equal(res.status, 302, 'blank email is accepted');
    const create = shopifyCalls.filter(c => c.op === 'create').at(-1);
    assert.equal(create.input.email, undefined);
    assert.equal(create.input.phone, '+919123456789');
    const sent = paymentRequests.at(-1).body;
    assert.equal(sent.customer.email, undefined);
    assert.equal(sent.customer.verified, true);
  });

  test('EXPIRED on an awaiting checkout marks it failed and offers retry', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 1, quantity: 2 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart }).toString() });
    const id = start.headers.get('location').split('/').pop();
    bridge.ledger.updateCheckout(id, { status: 'awaiting_payment', draftGid: 'gid://shopify/DraftOrder/9002', draftId: '9002', draftName: '#D2', totalPaise: 1000, currency: 'INR', youpiPaymentId: 'pay_x', contact: { email: 'a@b.co', phone: '+911111111111' }, address: { firstName: 'A', lastName: 'B', address1: 'x', city: 'y', zip: '110001', provinceCode: 'DL' }, shipping: { handle: 'h' } });
    const body = JSON.stringify({ event: 'EXPIRED', orderId: 'shopify-draft-9002', amountPaise: 1000, amount: '10.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '', paymentId: 'pay_x' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'EXPIRED' }), body });
    assert.equal(res.status, 200);
    assert.equal(bridge.ledger.findCheckout(id).status, 'failed');
    // Within the grace period the payer still sees "Confirming" (the gateway may rebound the session).
    let ret = await fetch(`${bridgeUrl}/checkout/${id}/return`);
    assert.match(await ret.text(), /Confirming your payment/);
    assert.equal((await (await fetch(`${bridgeUrl}/checkout/${id}/status`)).json()).status, 'awaiting_payment');
    // After the grace period the failure is final and retry is offered.
    bridge.ledger.db.prepare('UPDATE checkouts SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 60 * 1000).toISOString(), id);
    ret = await fetch(`${bridgeUrl}/checkout/${id}/return`);
    assert.match(await ret.text(), /Try paying again/);
    assert.equal((await (await fetch(`${bridgeUrl}/checkout/${id}/status`)).json()).status, 'failed');
  });

  test('one-page form: a single Full name field is split for Shopify and one-word names are accepted', async () => {
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart: JSON.stringify({ items: [{ variant_id: 111, quantity: 1 }] }) }).toString() });
    const path = start.headers.get('location');
    const before = shopifyCalls.filter(c => c.op === 'calc').length;
    const res = await fetch(`${bridgeUrl}${path}/pay`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ phone: '9123456780', fullName: '  Priya   Sharma Rao ', address1: '7 Lake View', city: 'Pune', zip: '411001', provinceCode: 'MH' }).toString() });
    assert.equal(res.status, 302, await res.text());
    const calc = shopifyCalls.filter(c => c.op === 'calc').slice(before).find(c => c.input.shippingAddress);
    assert.equal(calc.input.shippingAddress.firstName, 'Priya');
    assert.equal(calc.input.shippingAddress.lastName, 'Sharma Rao');

    const start2 = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ cart: JSON.stringify({ items: [{ variant_id: 111, quantity: 1 }] }) }).toString() });
    const path2 = start2.headers.get('location');
    const res2 = await fetch(`${bridgeUrl}${path2}/pay`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ phone: '9123456781', fullName: 'Arjun', address1: '7 Lake View', city: 'Pune', zip: '411001', provinceCode: 'MH' }).toString() });
    assert.equal(res2.status, 302, await res2.text());
    const calc2 = shopifyCalls.filter(c => c.op === 'calc' && c.input.shippingAddress).pop();
    assert.equal(calc2.input.shippingAddress.firstName, 'Arjun');
    assert.equal(calc2.input.shippingAddress.lastName, undefined, 'empty last name is omitted, not sent as ""');
  });
});
