import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { ShopifyBridgeServer, verifyShopifyHmac, parseOrderNumber } from '../server.js';
import { BridgeLedger } from '../ledger.js';
import { normalizeWebhookOrder } from '../shopify-admin.js';

const SHOPIFY_SECRET = 'shopify_test_signing_secret';
const YOUPI_SECRET = 'youpi_test_webhook_secret';
const SHOP = 'example-test.myshopify.com';

function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function readJson(req) {
  return new Promise(resolve => { let b = ''; req.on('data', c => b += c); req.on('end', () => resolve(b ? JSON.parse(b) : {})); });
}

function shopifyHmac(body) {
  return crypto.createHmac('sha256', SHOPIFY_SECRET).update(body).digest('base64');
}

function youpiHeaders(body, { event = 'RECONCILED', deliveryId = crypto.randomUUID(), timestamp = Date.now() } = {}) {
  const sig = crypto.createHmac('sha256', YOUPI_SECRET).update(body, 'utf8').digest('hex');
  const sig2 = crypto.createHmac('sha256', YOUPI_SECRET).update(`${timestamp}.${body}`, 'utf8').digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Gateway-Event': event,
    'X-Gateway-Signature': `sha256=${sig}`,
    'X-Gateway-Signature-V2': `sha256=${sig2}`,
    'X-Gateway-Delivery-Id': deliveryId,
    'X-Gateway-Timestamp': String(timestamp)
  };
}

const SHOPIFY_ORDER_PAYLOAD = {
  id: 7893063499932,
  admin_graphql_api_id: 'gid://shopify/Order/7893063499932',
  name: '#1021',
  order_number: 1021,
  financial_status: 'pending',
  currency: 'INR',
  current_total_price: '599.00',
  current_total_price_set: { shop_money: { amount: '599.00', currency_code: 'INR' } },
  payment_gateway_names: ['manual'],
  gateway: 'manual',
  order_status_url: 'https://example-test.myshopify.com/123/orders/abc/authenticate?key=k',
  email: 'buyer@example.com',
  confirmation_number: 'KAAL6TIK5'
};

describe('Shopify bridge', () => {
  let paymentApi, shopifyApi, bridge, bridgeUrl, bridgeServer;
  const paymentRequests = [];
  const shopifyMutations = [];
  let shopifyOrderFinancialStatus = 'PENDING';

  before(async () => {
    paymentApi = await startMock(async (req, res) => {
      if (req.method === 'POST' && req.url === '/api/v1/payments') {
        const body = await readJson(req);
        paymentRequests.push({ headers: req.headers, body });
        if (req.headers['x-merchant-key'] !== 'mk_live_test') { res.writeHead(401); return res.end('{"error":"bad key"}'); }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          paymentId: 'pay_test_1', orderId: body.orderId, amount: body.amount, amountPaise: '59900',
          currency: 'INR', status: 'ACTIVE', checkoutUrl: 'http://localhost:7000/checkout/pay_test_1'
        }));
      }
      res.writeHead(404); res.end();
    });

    shopifyApi = await startMock(async (req, res) => {
      const body = await readJson(req);
      assert.equal(req.headers['x-shopify-access-token'], 'shpat_test_token');
      const q = body.query || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (q.includes('BridgeOrderByName')) {
        const node = {
          id: 'gid://shopify/Order/7893063499932', name: '#1021', legacyResourceId: '7893063499932',
          confirmationNumber: 'KAAL6TIK5', displayFinancialStatus: shopifyOrderFinancialStatus,
          paymentGatewayNames: ['manual'], statusPageUrl: SHOPIFY_ORDER_PAYLOAD.order_status_url,
          email: 'buyer@example.com', phone: null,
          totalPriceSet: { shopMoney: { amount: '599.0', currencyCode: 'INR' } },
          totalOutstandingSet: { shopMoney: { amount: shopifyOrderFinancialStatus === 'PAID' ? '0.0' : '599.0', currencyCode: 'INR' } }
        };
        return res.end(JSON.stringify({ data: { orders: { nodes: body.variables.q === 'name:#1021' ? [node] : [] } } }));
      }
      if (q.includes('orderMarkAsPaid')) {
        shopifyMutations.push({ op: 'markPaid', vars: body.variables });
        shopifyOrderFinancialStatus = 'PAID';
        return res.end(JSON.stringify({ data: { orderMarkAsPaid: { order: { id: body.variables.input.id, displayFinancialStatus: 'PAID' }, userErrors: [] } } }));
      }
      if (q.includes('tagsAdd')) {
        shopifyMutations.push({ op: 'tags', vars: body.variables });
        return res.end(JSON.stringify({ data: { tagsAdd: { userErrors: [] } } }));
      }
      if (q.includes('metafieldsSet')) {
        shopifyMutations.push({ op: 'metafield', vars: body.variables });
        return res.end(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } }));
      }
      res.end(JSON.stringify({ errors: [{ message: `unexpected query: ${q.slice(0, 40)}` }] }));
    });

    bridge = new ShopifyBridgeServer({
      ledger: new BridgeLedger(':memory:'),
      shopDomain: SHOP,
      webhookSecret: SHOPIFY_SECRET,
      adminAccessToken: 'shpat_test_token',
      adminApiBase: shopifyApi.url,
      youpiApiUrl: paymentApi.url,
      youpiMerchantId: 'merchant-test',
      youpiApiKey: 'mk_live_test',
      youpiWebhookSecret: YOUPI_SECRET,
      publicUrl: 'https://pay.example.com',
      logger: () => {}
    });
    bridgeServer = bridge.createServer();
    await new Promise(r => bridgeServer.listen(0, '127.0.0.1', r));
    bridgeUrl = `http://127.0.0.1:${bridgeServer.address().port}`;
  });

  after(async () => {
    await new Promise(r => bridgeServer.close(r));
    bridge.close();
    paymentApi.server.close();
    shopifyApi.server.close();
  });

  test('helpers: HMAC verification and order number parsing', () => {
    const body = Buffer.from('{"a":1}');
    assert.equal(verifyShopifyHmac(body, shopifyHmac(body), SHOPIFY_SECRET), true);
    assert.equal(verifyShopifyHmac(body, shopifyHmac(Buffer.from('{"a":2}')), SHOPIFY_SECRET), false);
    assert.equal(verifyShopifyHmac(body, 'not-base64!!', SHOPIFY_SECRET), false);
    assert.equal(parseOrderNumber('#1021'), 1021);
    assert.equal(parseOrderNumber(' 1021 '), 1021);
    assert.equal(parseOrderNumber('abc'), null);
    assert.equal(parseOrderNumber('0'), null);
    const normalized = normalizeWebhookOrder(SHOPIFY_ORDER_PAYLOAD);
    assert.equal(normalized.totalPaise, 59900);
    assert.equal(normalized.orderNumber, 1021);
    assert.equal(normalized.gateway, 'manual');
  });

  test('health reports missing config as empty when fully configured', async () => {
    const res = await fetch(`${bridgeUrl}/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.missingConfig, []);
    assert.equal(body.shop, SHOP);
  });

  test('rejects a Shopify webhook with a bad signature', async () => {
    const raw = JSON.stringify(SHOPIFY_ORDER_PAYLOAD);
    const res = await fetch(`${bridgeUrl}/shopify/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': shopifyHmac('tampered'), 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': SHOP },
      body: raw
    });
    assert.equal(res.status, 401);
    assert.equal(bridge.ledger.findOrder('7893063499932'), null);
  });

  test('rejects a Shopify webhook from another shop', async () => {
    const raw = JSON.stringify(SHOPIFY_ORDER_PAYLOAD);
    const res = await fetch(`${bridgeUrl}/shopify/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': shopifyHmac(raw), 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': 'other.myshopify.com' },
      body: raw
    });
    assert.equal(res.status, 403);
  });

  test('ignores orders that are not pending manual payments', async () => {
    const raw = JSON.stringify({ ...SHOPIFY_ORDER_PAYLOAD, id: 1, order_number: 1, name: '#1', financial_status: 'paid', payment_gateway_names: ['shopify_payments'] });
    const res = await fetch(`${bridgeUrl}/shopify/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': shopifyHmac(raw), 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': SHOP },
      body: raw
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.tracked, false);
    assert.equal(bridge.ledger.findOrder('1'), null);
  });

  test('tracks a pending manual-payment order from orders/create', async () => {
    const raw = JSON.stringify(SHOPIFY_ORDER_PAYLOAD);
    const res = await fetch(`${bridgeUrl}/shopify/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': shopifyHmac(raw), 'X-Shopify-Topic': 'orders/create', 'X-Shopify-Shop-Domain': SHOP },
      body: raw
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.tracked, true);
    assert.equal(body.payUrl, 'https://pay.example.com/pay/1021');
    const stored = bridge.ledger.findOrderByNumber(1021);
    assert.equal(stored.totalPaise, 59900);
    assert.equal(stored.financialStatus, 'pending');
  });

  test('GET /pay/:number creates a YOUPI session and redirects to the checkout', async () => {
    const res = await fetch(`${bridgeUrl}/pay/1021`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'http://localhost:7000/checkout/pay_test_1');
    assert.equal(paymentRequests.length, 1);
    const sent = paymentRequests[0];
    assert.equal(sent.headers['x-merchant-id'], 'merchant-test');
    assert.equal(sent.body.orderId, 'shopify-7893063499932');
    assert.equal(sent.body.amount, '599.00');
    assert.equal(sent.body.currency, 'INR');
    assert.equal(sent.body.returnUrl, SHOPIFY_ORDER_PAYLOAD.order_status_url);
    assert.equal(sent.body.metadata.shopifyOrderName, '#1021');
    assert.equal(bridge.ledger.findOrder('7893063499932').youpiPaymentId, 'pay_test_1');
  });

  test('GET /pay with an unknown number renders the lookup form with an error', async () => {
    const res = await fetch(`${bridgeUrl}/pay/999999`);
    assert.equal(res.status, 404);
    const html = await res.text();
    assert.match(html, /could not find order #999999/);
  });

  test('POST /pay form redirects to /pay/:number', async () => {
    const res = await fetch(`${bridgeUrl}/pay`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'order=%231021' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/pay/1021');
  });

  test('rejects a YOUPI webhook with a bad signature or stale timestamp', async () => {
    const body = JSON.stringify({ event: 'RECONCILED', orderId: 'shopify-7893063499932', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'RECONCILED', utr: '123456789012', paymentId: 'pay_test_1' });
    const bad = { ...youpiHeaders(body), 'X-Gateway-Signature': 'sha256=' + 'a'.repeat(64) };
    let res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: bad, body });
    assert.equal(res.status, 401);
    res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { timestamp: Date.now() - 3 * 60 * 60 * 1000 }), body });
    assert.equal(res.status, 401);
    assert.equal(shopifyMutations.filter(m => m.op === 'markPaid').length, 0);
  });

  test('OBSERVED_SUCCESS tags the order but does not mark it paid by default', async () => {
    const body = JSON.stringify({ event: 'OBSERVED_SUCCESS', orderId: 'shopify-7893063499932', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '123456789012', paymentId: 'pay_test_1' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'OBSERVED_SUCCESS' }), body });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.markedPaid, false);
    const tagCall = shopifyMutations.find(m => m.op === 'tags');
    assert.ok(tagCall, 'tagsAdd was called');
    assert.deepEqual(tagCall.vars.tags, ['youpi-observed', 'upi-utr-123456789012']);
    assert.equal(shopifyMutations.filter(m => m.op === 'markPaid').length, 0);
    assert.equal(bridge.ledger.findOrder('7893063499932').youpiStatus, 'OBSERVED_SUCCESS');
  });

  test('amount mismatch is flagged for review and never marks paid', async () => {
    const body = JSON.stringify({ event: 'RECONCILED', orderId: 'shopify-7893063499932', amountPaise: 50000, amount: '500.00', currency: 'INR', method: 'UPI', settlementState: 'RECONCILED', utr: '999999999999', paymentId: 'pay_test_1' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body), body });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.flagged, 'mismatch');
    assert.equal(shopifyMutations.filter(m => m.op === 'markPaid').length, 0);
    assert.ok(shopifyMutations.some(m => m.op === 'tags' && m.vars.tags.includes('youpi-mismatch')));
  });

  test('RECONCILED marks the Shopify order paid exactly once, even when redelivered', async () => {
    const body = JSON.stringify({ event: 'RECONCILED', orderId: 'shopify-7893063499932', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'RECONCILED', utr: '123456789012', paymentId: 'pay_test_1' });
    const headers = youpiHeaders(body);
    let res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers, body });
    let json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.markedPaid, true);
    const markCalls = shopifyMutations.filter(m => m.op === 'markPaid');
    assert.equal(markCalls.length, 1);
    assert.equal(markCalls[0].vars.input.id, 'gid://shopify/Order/7893063499932');

    // Same delivery id again (gateway retry) -> duplicate, no second mutation.
    res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers, body });
    json = await res.json();
    assert.equal(json.duplicate, true);
    // Different delivery id for the same order -> already claimed, no second mutation.
    res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body), body });
    json = await res.json();
    assert.equal(json.markedPaid, false);
    assert.equal(shopifyMutations.filter(m => m.op === 'markPaid').length, 1);
    assert.equal(bridge.ledger.findOrder('7893063499932').financialStatus, 'paid');
  });

  test('GET /pay/:number for a paid order shows the paid page and creates no new session', async () => {
    const before = paymentRequests.length;
    const res = await fetch(`${bridgeUrl}/pay/1021`, { redirect: 'manual' });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /already marked as paid/);
    assert.equal(paymentRequests.length, before);
  });

  test('SUCCESS for a non-UPI method never marks paid', async () => {
    const ledger = bridge.ledger;
    ledger.upsertOrder({ ...normalizeWebhookOrder({ ...SHOPIFY_ORDER_PAYLOAD, id: 42, order_number: 1042, name: '#1042', admin_graphql_api_id: 'gid://shopify/Order/42' }) });
    const body = JSON.stringify({ event: 'SUCCESS', orderId: 'shopify-42', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'COD', settlementState: 'NOT_BANK_SETTLEMENT', utr: '', paymentId: 'pay_cod' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'SUCCESS' }), body });
    const json = await res.json();
    assert.equal(json.markedPaid, false);
    assert.equal(shopifyMutations.filter(m => m.op === 'markPaid' && m.vars.input.id === 'gid://shopify/Order/42').length, 0);
  });

  test('EXPIRED clears the attached session so the customer can retry', async () => {
    bridge.ledger.attachPayment('42', 'pay_old', 'ACTIVE');
    const body = JSON.stringify({ event: 'EXPIRED', orderId: 'shopify-42', amountPaise: 59900, amount: '599.00', currency: 'INR', method: 'UPI', settlementState: 'NOT_RECONCILED', utr: '', paymentId: 'pay_old' });
    const res = await fetch(`${bridgeUrl}/youpi/webhook`, { method: 'POST', headers: youpiHeaders(body, { event: 'EXPIRED' }), body });
    assert.equal(res.status, 200);
    const order = bridge.ledger.findOrder('42');
    assert.equal(order.youpiPaymentId, null);
    assert.equal(order.youpiStatus, 'EXPIRED');
  });
});

describe('Shopify Admin client credentials grant', () => {
  test('mints a token from client id/secret, caches it, and refreshes on 401', async () => {
    const { ShopifyAdminClient } = await import('../shopify-admin.js');
    const calls = [];
    let tokenCounter = 0;
    let rejectNextGraphql = false;
    const mock = await startMock(async (req, res) => {
      const body = await new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
      calls.push({ url: req.url, body, token: req.headers['x-shopify-access-token'] });
      if (req.url === '/admin/oauth/access_token') {
        const params = new URLSearchParams(body);
        assert.equal(params.get('grant_type'), 'client_credentials');
        assert.equal(params.get('client_id'), 'cid_test');
        assert.equal(params.get('client_secret'), 'csecret_test');
        tokenCounter += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: `tok_${tokenCounter}`, scope: 'read_orders,write_orders', expires_in: 86399 }));
      }
      if (rejectNextGraphql) { rejectNextGraphql = false; res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"errors":"[API] Invalid API key or access token"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { tagsAdd: { userErrors: [] } } }));
    });
    try {
      const client = new ShopifyAdminClient({ shopDomain: SHOP, clientId: 'cid_test', clientSecret: 'csecret_test', apiBase: mock.url, apiVersion: '2026-07' });
      assert.equal(client.enabled, true);
      await client.addTags('gid://shopify/Order/1', ['a']);
      await client.addTags('gid://shopify/Order/1', ['b']);
      assert.equal(calls.filter(c => c.url === '/admin/oauth/access_token').length, 1, 'token minted once and cached');
      assert.equal(calls.at(-1).token, 'tok_1');
      assert.equal(calls.at(-1).url, '/admin/api/2026-07/graphql.json');
      rejectNextGraphql = true;
      await client.addTags('gid://shopify/Order/1', ['c']);
      assert.equal(calls.filter(c => c.url === '/admin/oauth/access_token').length, 2, 'refreshed after 401');
      assert.equal(calls.at(-1).token, 'tok_2');
    } finally {
      mock.server.close();
    }
  });
});
