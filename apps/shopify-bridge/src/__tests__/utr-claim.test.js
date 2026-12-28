import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ShopifyBridgeServer, normalizeUtr } from '../server.js';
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
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const JSON_CT = { 'Content-Type': 'application/json' };

describe('Customer UTR claim ("I have paid")', () => {
  let paymentApi, shopifyApi, bridge, bridgeServer, bridgeUrl;
  const shopifyCalls = [];
  let draftSeq = 9000;
  let paySeq = 0;
  let gatewayHits = 0; // every call the bridge makes to the gateway (there is no cancel path; a claim must not add one)

  before(async () => {
    paymentApi = await startMock(async (req, res) => {
      gatewayHits++;
      const body = await readJson(req);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paymentId: `pay_${++paySeq}`, orderId: body.orderId, amount: body.amount, amountPaise: '59900', currency: 'INR', status: 'INITIATED', checkoutUrl: `http://localhost:7000/checkout/pay_${paySeq}` }));
    });
    shopifyApi = await startMock(async (req, res) => {
      const body = await readJson(req);
      const q = body.query || '';
      const v = body.variables || {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (q.includes('draftOrderCalculate')) {
        const input = v.input;
        if (input.email && /reject@/.test(input.email)) return res.end(JSON.stringify({ data: { draftOrderCalculate: { calculatedDraftOrder: null, userErrors: [{ field: ['input', 'email'], message: 'Email contains an invalid domain name' }] } } }));
        if (input.phone && !/^\+91[6-9]\d{9}$/.test(input.phone)) return res.end(JSON.stringify({ data: { draftOrderCalculate: { calculatedDraftOrder: null, userErrors: [{ field: ['input', 'phone'], message: 'Phone is invalid' }] } } }));
        return res.end(JSON.stringify({ data: { draftOrderCalculate: { calculatedDraftOrder: {
          currencyCode: 'INR', taxesIncluded: true,
          lineItems: [{ title: 'T3 Power Bank', variantTitle: 'Orange', quantity: 1, requiresShipping: true, originalUnitPriceSet: money('599.00'), discountedTotalSet: money('599.00'), image: null }],
          availableShippingRates: input.shippingAddress ? [{ handle: 'free', title: 'Free Shipping', price: { amount: '0.0', currencyCode: 'INR' } }] : [],
          shippingLine: input.shippingLine ? { title: 'Free Shipping' } : null,
          subtotalPriceSet: money('599.00'), totalShippingPriceSet: money('0.00'), totalTaxSet: money('91.37'), totalDiscountsSet: money('0.00'), totalPriceSet: money('599.00'), warnings: []
        }, userErrors: [] } } }));
      }
      if (q.includes('draftOrderCreate')) {
        const id = ++draftSeq;
        shopifyCalls.push({ op: 'create', draftId: String(id) });
        return res.end(JSON.stringify({ data: { draftOrderCreate: { draftOrder: { id: `gid://shopify/DraftOrder/${id}`, legacyResourceId: String(id), name: `#D${id}`, status: 'OPEN', totalPriceSet: money('599.00'), order: null }, userErrors: [] } } }));
      }
      if (q.includes('draftOrderComplete')) {
        const draftId = String(v.id).split('/').pop();
        const orderId = Number(draftId) - 4000;
        shopifyCalls.push({ op: 'complete', id: v.id, paymentPending: v.paymentPending });
        return res.end(JSON.stringify({ data: { draftOrderComplete: { draftOrder: { id: v.id, legacyResourceId: draftId, name: `#D${draftId}`, status: 'COMPLETED', totalPriceSet: money('599.00'),
          order: { id: `gid://shopify/Order/${orderId}`, legacyResourceId: String(orderId), name: `#${orderId}`, statusPageUrl: `https://example-test.myshopify.com/1/orders/tok${orderId}/authenticate?key=k`, displayFinancialStatus: v.paymentPending ? 'PENDING' : 'PAID' } }, userErrors: [] } } }));
      }
      if (q.includes('BridgeDraft(')) {
        const draftId = String(v.id).split('/').pop();
        return res.end(JSON.stringify({ data: { draftOrder: { id: v.id, legacyResourceId: draftId, name: `#D${draftId}`, status: 'OPEN', totalPriceSet: money('599.00'), order: null } } }));
      }
      if (q.includes('tagsAdd')) { shopifyCalls.push({ op: 'tags', vars: v }); return res.end(JSON.stringify({ data: { tagsAdd: { userErrors: [] } } })); }
      if (q.includes('tagsRemove')) { shopifyCalls.push({ op: 'untag', vars: v }); return res.end(JSON.stringify({ data: { tagsRemove: { userErrors: [] } } })); }
      if (q.includes('metafieldsSet')) { shopifyCalls.push({ op: 'metafield', fields: v.metafields }); return res.end(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } })); }
      if (q.includes('orderMarkAsPaid')) { shopifyCalls.push({ op: 'markPaid', vars: v }); return res.end(JSON.stringify({ data: { orderMarkAsPaid: { order: { id: v.input.id, displayFinancialStatus: 'PAID' }, userErrors: [] } } })); }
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

  const completes = () => shopifyCalls.filter(c => c.op === 'complete');
  const tagsFor = (orderGid) => shopifyCalls.filter(c => c.op === 'tags' && c.vars.id === orderGid).flatMap(c => c.vars.tags);

  /** Cart -> details -> Pay with UPI: a checkout in awaiting_payment with a draft and a gateway session. */
  async function startCheckout() {
    const cart = JSON.stringify({ items: [{ variant_id: 53810200183095, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ cart }).toString() });
    const id = start.headers.get('location').split('/').pop();
    const pay = await fetch(`${bridgeUrl}/checkout/${id}/pay`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ email: 'buyer@example.com', phone: '9876543210', firstName: 'Test', lastName: 'Buyer', address1: '12 MG Road', city: 'Bengaluru', zip: '560001', provinceCode: 'KA' }).toString() });
    assert.equal(pay.status, 302);
    const co = bridge.ledger.findCheckout(id);
    assert.equal(co.status, 'awaiting_payment');
    return co;
  }
  async function webhook(draftId, { event = 'OBSERVED_SUCCESS', utr = '', paymentId = null, amountPaise = 59900 } = {}) {
    const body = JSON.stringify({ event, orderId: `shopify-draft-${draftId}`, amountPaise, amount: (amountPaise / 100).toFixed(2), currency: 'INR', method: 'UPI', settlementState: event === 'RECONCILED' ? 'RECONCILED' : 'NOT_RECONCILED', utr, paymentId });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event }), body });
    return { status: res.status, json: await res.json() };
  }
  /** Gateway EXPIRED, then age the checkout past the failure grace window so the failure is final. */
  async function expire(co) {
    const { json } = await webhook(co.draftId, { event: 'EXPIRED', paymentId: co.youpiPaymentId });
    assert.equal(json.completed, false);
    bridge.ledger.db.prepare('UPDATE checkouts SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 60 * 1000).toISOString(), co.id);
    assert.equal(bridge.ledger.findCheckout(co.id).status, 'failed');
  }

  let coA; // the main claimed checkout
  const UTR_A = '412345678901';

  test('normalizeUtr trims, strips spaces and upper-cases', () => {
    assert.equal(normalizeUtr('  4123 4567 8901 '), '412345678901');
    assert.equal(normalizeUtr('icic1234abcd'), 'ICIC1234ABCD');
  });

  test('return page of an expired checkout shows the claim form, the amount and "Try paying again"', async () => {
    coA = await startCheckout();
    await expire(coA);
    const res = await fetch(`${bridgeUrl}/checkout/${coA.id}/return`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Did you already pay\?/);
    assert.match(html, /id="utr-claim-form"/);
    assert.match(html, /id="utr" name="utr"[^>]*inputmode="numeric"[^>]*autocomplete="off"/);
    assert.match(html, /₹599\.00/);
    assert.match(html, /Confirm my payment/);
    assert.match(html, /UPI transaction ID/); // Google Pay hint
    assert.match(html, /UPI Ref No/);         // Paytm hint
    assert.match(html, new RegExp(`id="utr-claim-retry" href="/checkout/${coA.id}/pay">Try paying again`));
    assert.doesNotMatch(html, /Payment not completed/);
  });

  test('GET /checkout/:id/claim and /return?claim=1 render the claim form while the payment is still awaited', async () => {
    const co = await startCheckout();
    for (const path of [`/checkout/${co.id}/claim`, `/checkout/${co.id}/return?claim=1`]) {
      const res = await fetch(`${bridgeUrl}${path}`);
      assert.equal(res.status, 200, path);
      const html = await res.text();
      assert.match(html, /id="utr-claim-form"/, path);
      assert.match(html, new RegExp(`action="/checkout/${co.id}/claim"`), path);
    }
    // The plain waiting page keeps the spinner and carries the form below it.
    const waiting = await (await fetch(`${bridgeUrl}/checkout/${co.id}/return`)).text();
    assert.match(waiting, /Confirming your payment/);
    assert.match(waiting, /id="utr-claim-form"/);
  });

  test('a malformed UTR is rejected with 400 and an inline error; nothing is created', async () => {
    const before = completes().length;
    for (const utr of ['abc', '12 34', 'bad utr!!!!!!']) {
      const res = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { method: 'POST', headers: FORM, body: new URLSearchParams({ utr }).toString() });
      assert.equal(res.status, 400, utr);
      const html = await res.text();
      assert.match(html, /id="utr-claim-error"[^>]*>Enter the 12-digit UPI transaction ID \/ UTR shown in your payment app</, utr);
      assert.match(html, /id="utr-claim-form"/);
    }
    const json = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { method: 'POST', headers: JSON_CT, body: JSON.stringify({ utr: 'x' }) });
    assert.equal(json.status, 400);
    assert.equal((await json.json()).code, 'UTR_INVALID');
    assert.equal(completes().length, before);
    assert.equal(bridge.ledger.findCheckout(coA.id).status, 'failed');
  });

  test('a valid claim completes the draft with paymentPending, tags + metafield the order, and /status reports completed', async () => {
    const hitsBefore = gatewayHits;
    const res = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { method: 'POST', headers: FORM, body: new URLSearchParams({ utr: ' 4123 4567 8901 ' }).toString() });
    assert.equal(res.status, 200);
    assert.equal(gatewayHits, hitsBefore, 'the gateway session is left alone (not cancelled)');
    const html = await res.text();
    assert.match(html, /Confirming your payment/, 'responds with the waiting page (pixel + redirect via /status)');
    assert.match(html, new RegExp(`/checkout/${coA.id}/status`));

    const complete = completes().at(-1);
    assert.equal(complete.id, coA.draftGid);
    assert.equal(complete.paymentPending, true);

    const co = bridge.ledger.findCheckout(coA.id);
    assert.equal(co.status, 'claimed');
    assert.equal(co.claimedUtr, UTR_A);
    assert.equal(co.orderName, '#5001');
    assert.equal(co.orderGid, 'gid://shopify/Order/5001');
    assert.match(co.statusPageUrl, /orders\/tok5001\/authenticate/);
    assert.equal(co.youpiStatus, 'CUSTOMER_UTR_CLAIM');

    const tagCall = shopifyCalls.find(c => c.op === 'tags' && c.vars.id === co.orderGid);
    assert.deepEqual(tagCall.vars.tags, ['youpi-claimed', 'utr-unverified', 'youpi-needs-review', `upi-utr-${UTR_A}`]);
    const claimedMeta = shopifyCalls.find(c => c.op === 'metafield' && c.fields[0].key === 'claimed_utr');
    assert.deepEqual(claimedMeta.fields, [{ ownerId: co.orderGid, namespace: 'youpi', key: 'claimed_utr', type: 'single_line_text_field', value: UTR_A }]);
    assert.ok(shopifyCalls.some(c => c.op === 'metafield' && c.fields[0].key === 'last_event' && c.fields[0].type === 'json' && JSON.parse(c.fields[0].value).event === 'CUSTOMER_UTR_CLAIM'));

    const order = bridge.ledger.findOrder('5001');
    assert.equal(order.financialStatus, 'pending');
    assert.equal(order.gateway, 'youpi-pay-first');
    const claim = bridge.ledger.findUtrClaim(UTR_A);
    assert.equal(claim.checkoutId, coA.id);
    assert.equal(claim.orderName, '#5001');
    assert.equal(claim.verifiedAt, null);
    assert.equal(bridge.ledger.findUtrClaimByCheckout(coA.id).utrNorm, UTR_A);
    assert.ok(bridge.ledger.isPaidClaimed(`draft:${coA.draftId}`), 'the draft lock is held by the claim');
    assert.equal(bridge.ledger.isPaidClaimed('5001'), false, 'the order-level paid claim is left for the bank evidence');

    const st = await (await fetch(`${bridgeUrl}/checkout/${coA.id}/status`)).json();
    assert.deepEqual(st, { status: 'completed', redirect: co.statusPageUrl, orderName: '#5001' });
    const ret = await fetch(`${bridgeUrl}/checkout/${coA.id}/return`, { redirect: 'manual' });
    assert.equal(ret.status, 302);
    assert.equal(ret.headers.get('location'), co.statusPageUrl);
    const claimPage = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { redirect: 'manual' });
    assert.equal(claimPage.status, 302);
    const payPage = await fetch(`${bridgeUrl}/checkout/${coA.id}/pay`, { redirect: 'manual' });
    assert.equal(payPage.status, 302, 'retrying payment on a claimed checkout goes to the order');
  });

  test('the same UTR on another checkout is refused with 409', async () => {
    const coB = await startCheckout();
    await expire(coB);
    const before = completes().length;
    const res = await fetch(`${bridgeUrl}/checkout/${coB.id}/claim`, { method: 'POST', headers: FORM, body: new URLSearchParams({ utr: '4123 4567 8901' }).toString() });
    assert.equal(res.status, 409);
    const html = await res.text();
    assert.match(html, /id="utr-claim-error"[^>]*>This transaction ID was already used for another order\.</);
    const json = await fetch(`${bridgeUrl}/checkout/${coB.id}/claim`, { method: 'POST', headers: JSON_CT, body: JSON.stringify({ utr: UTR_A }) });
    assert.equal(json.status, 409);
    assert.equal((await json.json()).code, 'UTR_DUPLICATE');
    assert.equal(completes().length, before);
    assert.equal(bridge.ledger.findCheckout(coB.id).status, 'failed');
  });

  test('claiming an already-claimed or completed checkout redirects to its order status page', async () => {
    const before = completes().length;
    const res = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ utr: '999999999999' }).toString() });
    assert.equal(res.status, 303);
    assert.match(res.headers.get('location'), /orders\/tok5001\/authenticate/);
    const json = await fetch(`${bridgeUrl}/checkout/${coA.id}/claim`, { method: 'POST', headers: JSON_CT, body: JSON.stringify({ utr: '999999999999' }) });
    assert.equal(json.status, 200);
    assert.equal((await json.json()).status, 'completed');
    assert.equal(completes().length, before);
    assert.equal(bridge.ledger.findUtrClaim('999999999999'), null);
  });

  test('a later OBSERVED_SUCCESS for the claimed checkout marks the order paid and swaps the review tags', async () => {
    const { status, json } = await webhook(coA.draftId, { utr: UTR_A, paymentId: coA.youpiPaymentId });
    assert.equal(status, 200);
    assert.equal(json.claimed, true);
    assert.equal(json.verified, true);
    assert.equal(json.markedPaid, true);
    assert.equal(json.orderName, '#5001');
    assert.equal(completes().filter(c => c.id === coA.draftGid).length, 1, 'no second draftOrderComplete');
    const markPaid = shopifyCalls.filter(c => c.op === 'markPaid');
    assert.equal(markPaid.length, 1);
    assert.equal(markPaid[0].vars.input.id, 'gid://shopify/Order/5001');
    const untag = shopifyCalls.find(c => c.op === 'untag');
    assert.deepEqual(untag.vars, { id: 'gid://shopify/Order/5001', tags: ['utr-unverified', 'youpi-needs-review'] });
    const added = tagsFor('gid://shopify/Order/5001');
    assert.ok(added.includes('utr-verified') && added.includes('youpi-observed'), `tags: ${added.join(',')}`);
    assert.equal(bridge.ledger.findOrder('5001').financialStatus, 'paid');
    assert.ok(bridge.ledger.findUtrClaim(UTR_A).verifiedAt, 'claim marked verified');
    const co = bridge.ledger.findCheckout(coA.id);
    assert.equal(co.status, 'completed');
    assert.equal(co.claimedUtr, UTR_A);

    // RECONCILED afterwards only tags; the order is not marked paid twice.
    const again = await webhook(coA.draftId, { event: 'RECONCILED', utr: UTR_A, paymentId: coA.youpiPaymentId });
    assert.equal(again.json.duplicateOrder, true);
    assert.equal(shopifyCalls.filter(c => c.op === 'markPaid').length, 1);
    assert.ok(tagsFor('gid://shopify/Order/5001').includes('youpi-reconciled'));
    const st = await (await fetch(`${bridgeUrl}/checkout/${coA.id}/status`)).json();
    assert.equal(st.status, 'completed');
  });

  test('bank evidence with a different UTR tags utr-mismatch instead of marking paid', async () => {
    const coC = await startCheckout();
    await expire(coC);
    const res = await fetch(`${bridgeUrl}/checkout/${coC.id}/claim`, { method: 'POST', headers: FORM, body: new URLSearchParams({ utr: '999988887777' }).toString() });
    assert.equal(res.status, 200);
    const co = bridge.ledger.findCheckout(coC.id);
    assert.equal(co.status, 'claimed');
    const paidBefore = shopifyCalls.filter(c => c.op === 'markPaid').length;
    const { json } = await webhook(coC.draftId, { utr: '111122223333', paymentId: coC.youpiPaymentId });
    assert.equal(json.verified, false);
    assert.equal(json.flagged, 'utr-mismatch');
    assert.equal(shopifyCalls.filter(c => c.op === 'markPaid').length, paidBefore);
    const tags = tagsFor(co.orderGid);
    assert.ok(tags.includes('utr-mismatch'));
    assert.ok(tags.includes('utr-unverified') && !tags.includes('utr-verified'));
    assert.equal(bridge.ledger.findOrder(co.orderId).financialStatus, 'pending');
    assert.equal(bridge.ledger.findCheckout(coC.id).status, 'claimed');
    assert.equal(bridge.ledger.findUtrClaim('999988887777').verifiedAt, null);
  });

  test('race: when the draft lock is already held, the claim does not complete the draft again', async () => {
    const coD = await startCheckout();
    assert.ok(bridge.ledger.claimPaid(`draft:${coD.draftId}`, 'delivery-1', 'OBSERVED_SUCCESS', '555555555555'), 'webhook path wins the lock first');
    const before = completes().length;
    const res = await fetch(`${bridgeUrl}/checkout/${coD.id}/claim`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ utr: '555555555555' }).toString() });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Confirming your payment/, 'waits for the in-flight completion');
    assert.equal(completes().length, before);
    assert.equal(bridge.ledger.findCheckout(coD.id).status, 'awaiting_payment');
    assert.equal(bridge.ledger.findUtrClaim('555555555555'), null);
    const json = await fetch(`${bridgeUrl}/checkout/${coD.id}/claim`, { method: 'POST', headers: JSON_CT, body: JSON.stringify({ utr: '555555555555' }) });
    assert.equal(json.status, 202);
    assert.equal(completes().length, before);
  });

  test('JSON claims are accepted and the automatic webhook path still completes drafts without paymentPending', async () => {
    const coE = await startCheckout();
    const res = await fetch(`${bridgeUrl}/checkout/${coE.id}/claim`, { method: 'POST', headers: JSON_CT, body: JSON.stringify({ utr: 'ICIC12345678' }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'completed');
    assert.equal(body.claimed, true);
    assert.match(body.redirect, /authenticate/);
    assert.equal(completes().at(-1).paymentPending, true);
    assert.equal(bridge.ledger.findUtrClaim('ICIC12345678').checkoutId, coE.id);

    const coF = await startCheckout();
    const { json } = await webhook(coF.draftId, { utr: '777777777777', paymentId: coF.youpiPaymentId });
    assert.equal(json.completed, true);
    assert.equal(completes().at(-1).paymentPending, false);
    assert.equal(bridge.ledger.findCheckout(coF.id).status, 'completed');
  });

  test('checkout without a draft cannot be claimed', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 1, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ cart }).toString() });
    const id = start.headers.get('location').split('/').pop();
    const get = await fetch(`${bridgeUrl}/checkout/${id}/claim`, { redirect: 'manual' });
    assert.equal(get.status, 303);
    assert.equal(get.headers.get('location'), `/checkout/${id}`);
    const post = await fetch(`${bridgeUrl}/checkout/${id}/claim`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ utr: '123456789012' }).toString() });
    assert.equal(post.status, 303);
  });

  test('a FAILED webhook after the customer pressed Payment Done does NOT place an order; the claim page carries the "done" intro', async () => {
    const co = await startCheckout();
    const before = completes().length;
    const body = JSON.stringify({ event: 'FAILED', orderId: `shopify-draft-${co.draftId}`, amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '', paymentId: co.youpiPaymentId, customerClaimedPaid: true, paymentDoneAt: new Date().toISOString() });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'FAILED' }), body });
    assert.equal((await res.json()).completed, false);
    assert.equal(completes().length, before, 'no automatic order');
    const fresh = bridge.ledger.findCheckout(co.id);
    assert.equal(fresh.status, 'failed');
    assert.equal(fresh.youpiStatus, 'FAILED_AFTER_PAYMENT_DONE');
    const page = await (await fetch(`${bridgeUrl}/checkout/${co.id}/claim?from=done`)).text();
    assert.match(page, /haven(&#39;|')t received the bank(&#39;|')s confirmation yet/);
    assert.match(page, /id="utr-claim-form"/);
    const expired = await (await fetch(`${bridgeUrl}/checkout/${co.id}/claim?from=expired`)).text();
    assert.match(expired, /payment window closed/);
  });

  test('the payment URL carries the store back-link and the form URL sends a paying customer back to the store', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 53810200183095, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ cart, return_to: 'https://example-test.myshopify.com/products/t3' }).toString() });
    const id = start.headers.get('location').split('/').pop();
    const pay = await fetch(`${bridgeUrl}/checkout/${id}/pay`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ phone: '9876543211', fullName: 'Back Test', address1: '12 MG Road', city: 'Bengaluru', zip: '560001', provinceCode: 'KA' }).toString() });
    assert.equal(pay.status, 302);
    assert.match(pay.headers.get('location'), /#.*back=https%3A%2F%2Fexample-test\.myshopify\.com%2Fproducts%2Ft3/);
    const back = await fetch(`${bridgeUrl}/checkout/${id}`, { redirect: 'manual' });
    assert.equal(back.status, 302);
    assert.equal(back.headers.get('location'), 'https://example-test.myshopify.com/products/t3');
    const ret = await fetch(`${bridgeUrl}/checkout/${id}/return`);
    assert.equal(ret.status, 200, 'the return/claim page is still reachable');
    const store = await fetch(`${bridgeUrl}/checkout/${id}/store`, { redirect: 'manual' });
    assert.equal(store.status, 302);
    assert.equal(store.headers.get('location'), 'https://example-test.myshopify.com/products/t3');
    for (const path of ['/', '/pay']) {
      const root = await fetch(`${bridgeUrl}${path}`, { redirect: 'manual' });
      assert.equal(root.status, 302, `${path} sends visitors to the store`);
      assert.equal(root.headers.get('location'), 'https://example-test.myshopify.com');
    }
    assert.equal((await fetch(`${bridgeUrl}/pay?form=1`)).status, 200, 'the order-number form stays reachable explicitly');
  });

  test('a FAILED webhook without Payment Done still just marks the checkout failed', async () => {
    const co = await startCheckout();
    const before = completes().length;
    const r = await webhook(co.draftId, { event: 'FAILED', paymentId: co.youpiPaymentId });
    assert.equal(r.json.completed, false);
    assert.equal(completes().length, before);
    assert.equal(bridge.ledger.findCheckout(co.id).status, 'failed');
  });

  test('an invalid phone is remembered for the form but never sent to Shopify, so the form keeps working', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 53810200183095, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ cart }).toString() });
    const id = start.headers.get('location').split('/').pop();
    const bad = await fetch(`${bridgeUrl}/checkout/${id}/pay`, { method: 'POST', headers: FORM, body: new URLSearchParams({ phone: '', fullName: 'No Phone', address1: '1 Road', city: 'Pune', zip: '411001', provinceCode: 'MH' }).toString() });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /10-digit Indian mobile number/);
    assert.equal(bridge.ledger.findCheckout(id).contact.phone, '+91');
    const form = await fetch(`${bridgeUrl}/checkout/${id}`);
    assert.equal(form.status, 200, 'form is still usable after an invalid phone was submitted');
    assert.match(await form.text(), /Delivery details/);
  });

  test('an email Shopify rejects is dropped (it is optional) and the checkout proceeds to payment', async () => {
    const cart = JSON.stringify({ items: [{ variant_id: 53810200183095, quantity: 1 }] });
    const start = await fetch(`${bridgeUrl}/checkout/start`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ cart }).toString() });
    const id = start.headers.get('location').split('/').pop();
    const pay = await fetch(`${bridgeUrl}/checkout/${id}/pay`, { method: 'POST', redirect: 'manual', headers: FORM, body: new URLSearchParams({ email: 'reject@gmail.coms', phone: '9876501234', fullName: 'Typo Email', address1: '1 Road', city: 'Pune', zip: '411001', provinceCode: 'MH' }).toString() });
    assert.equal(pay.status, 302, await pay.text());
    const co = bridge.ledger.findCheckout(id);
    assert.equal(co.status, 'awaiting_payment');
    assert.equal(co.contact.email, null);
  });

  test('POST /checkout/:id/event accepts a funnel beacon and logs one line without customer data', async () => {
    const co = await startCheckout();
    const res = await fetch(`${bridgeUrl}/checkout/${co.id}/event`, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Instagram 300.0' }, body: 'name=download_tap&detail=x%3Cscript%3E' });
    assert.equal(res.status, 204);
    const bad = await fetch(`${bridgeUrl}/checkout/${co.id}/event`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'name=not_a_real_event' });
    assert.equal(bad.status, 204, 'unknown names are ignored, never errors');
  });
});

describe('BridgeLedger utr_claims + migration', () => {
  test('claimed_utr column is added to a pre-existing checkouts table and utr_norm is unique', () => {
    // A live DB created before this feature: checkouts without claimed_utr, no utr_claims table.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ledger-'));
    const file = path.join(dir, 'ledger.sqlite');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE checkouts (id TEXT PRIMARY KEY, status TEXT NOT NULL, items TEXT NOT NULL, contact TEXT, address TEXT, shipping TEXT, totals TEXT,
      draft_gid TEXT, draft_id TEXT, draft_name TEXT, total_paise INTEGER, currency TEXT, youpi_payment_id TEXT, youpi_status TEXT, youpi_utr TEXT,
      order_gid TEXT, order_id TEXT, order_name TEXT, status_page_url TEXT, return_to TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO checkouts (id, status, items, created_at, updated_at) VALUES ('legacy', 'awaiting_payment', '[]', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z');`);
    assert.ok(!old.prepare('PRAGMA table_info(checkouts)').all().some(c => c.name === 'claimed_utr'));
    old.close();

    const ledger = new BridgeLedger(file);
    assert.ok(ledger.db.prepare('PRAGMA table_info(checkouts)').all().some(c => c.name === 'claimed_utr'), 'column added by ALTER TABLE');
    assert.ok(ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'utr_claims'").get());
    assert.equal(ledger.findCheckout('legacy').claimedUtr, null, 'existing rows survive the migration');
    ledger._ensureColumn('checkouts', 'claimed_utr', 'TEXT'); // idempotent on a second boot
    ledger.createCheckout({ id: 'abc', items: [], returnTo: null });
    ledger.updateCheckout('abc', { claimedUtr: '123456789012', status: 'claimed' });
    assert.equal(ledger.findCheckout('abc').claimedUtr, '123456789012');
    ledger.recordUtrClaim({ checkoutId: 'abc', utr: '1234 5678 9012', utrNorm: '123456789012', orderGid: 'gid://shopify/Order/1', orderName: '#1' });
    assert.throws(() => ledger.recordUtrClaim({ checkoutId: 'other', utr: '123456789012', utrNorm: '123456789012' }), /UNIQUE/);
    assert.equal(ledger.findUtrClaim('123456789012').utr, '1234 5678 9012');
    assert.equal(ledger.findUtrClaimByCheckout('abc').orderName, '#1');
    const verified = ledger.markUtrClaimVerified('123456789012');
    assert.ok(verified.verifiedAt);
    assert.equal(ledger.markUtrClaimVerified('123456789012').verifiedAt, verified.verifiedAt, 'first verification timestamp is kept');
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
