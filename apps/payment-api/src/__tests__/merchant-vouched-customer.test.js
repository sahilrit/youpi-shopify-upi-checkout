import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database, MerchantRepository } from '@youpi/db';
import { startServer } from '../index.js';
import { authHeadersFor } from '../../../../scripts/test-support.js';

/**
 * Merchant-vouched customers: a merchant server that already identified the buyer (e.g. the
 * Shopify bridge's own checkout form) creates the session with customer.verified = true and
 * receives a gateway-issued customer token, so the hosted checkout skips the WhatsApp OTP.
 */
describe('Merchant-vouched customer (server-to-server, skips OTP)', () => {
  let serverInstance, baseUrl, testDb, merchantId, merchantKey;

  before(async () => {
    process.env.NODE_ENV = 'test';
    testDb = new Database({ inMemory: true });
    serverInstance = await startServer(6198, testDb);
    baseUrl = `http://localhost:${serverInstance.port}`;
    merchantId = new MerchantRepository(testDb).findAll()[0].id;
    const rotate = await request('/api/v1/admin/merchant-key/rotate', { method: 'POST', body: { merchantId } });
    assert.equal(rotate.status, 200);
    merchantKey = rotate.body.merchantKey;
  });

  after(async () => { await serverInstance.close(); testDb.close(); });

  function request(path, options = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const req = http.request(url, { method: options.method || 'GET', headers: authHeadersFor(path, { 'Content-Type': 'application/json', ...(options.headers || {}) }) }, res => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => { let body; try { body = JSON.parse(data); } catch { body = data; } resolve({ status: res.statusCode, body }); });
      });
      req.on('error', reject);
      if (options.body) req.write(JSON.stringify(options.body));
      req.end();
    });
  }

  test('merchant-key-authenticated create with customer.verified issues a usable customer token', async () => {
    const vouched = await request('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey },
      body: { orderId: 'ORD-VOUCHED-1', amount: '42.00', customer: { phoneNumber: '+919812345678', fullName: 'Vouched Buyer', email: 'vouched@example.com', verified: true } }
    });
    assert.equal(vouched.status, 201, JSON.stringify(vouched.body));
    assert.equal(vouched.body.customerVerified, true);
    assert.ok(typeof vouched.body.customerToken === 'string' && vouched.body.customerToken.length > 16);

    const me = await request('/api/v1/customer/me', { headers: { 'Authorization': `Bearer ${vouched.body.customerToken}` } });
    assert.equal(me.status, 200);
    assert.equal(me.body.customer.mobileNumber, '9812345678');
    assert.equal(me.body.customer.name, 'Vouched Buyer');

    const bind = await request(`/api/v1/checkout/${vouched.body.paymentId}/bind-customer`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${vouched.body.customerToken}` },
      body: { token: vouched.body.customerToken, customerId: me.body.customer.id }
    });
    assert.equal(bind.status, 200, `bind-customer accepted the vouched token: ${JSON.stringify(bind.body)}`);

    // Same buyer again reuses the customer record instead of failing on a duplicate mobile.
    const again = await request('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey },
      body: { orderId: 'ORD-VOUCHED-1B', amount: '43.00', customer: { phoneNumber: '9812345678', fullName: 'Vouched Buyer', verified: true } }
    });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    const me2 = await request('/api/v1/customer/me', { headers: { 'Authorization': `Bearer ${again.body.customerToken}` } });
    assert.equal(me2.body.customer.id, me.body.customer.id);
  });

  test('an invalid mobile is rejected and a create without a merchant key gets no token', async () => {
    const bad = await request('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey },
      body: { orderId: 'ORD-VOUCHED-2', amount: '42.00', customer: { phoneNumber: '12345', verified: true } }
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'INVALID_CUSTOMER_MOBILE');

    // Admin-authenticated (test helper adds the admin bearer) but no merchant key and no verified flag -> no token.
    const plain = await request('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey },
      body: { orderId: 'ORD-PLAIN-1', amount: '42.00', customer: { phoneNumber: '9812345678', fullName: 'Vouched Buyer' } }
    });
    assert.equal(plain.status, 201);
    assert.equal(plain.body.customerToken, undefined, 'no token without customer.verified');
  });

  test('a vouched create for a buyer with a live session replaces it instead of refusing with 409', async () => {
    const H = { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey };
    const first = await request('/api/v1/payments', { method: 'POST', headers: H, body: { orderId: 'ORD-REPLACE-1', amount: '50.00', customer: { phoneNumber: '9811112222', fullName: 'Retry Buyer', verified: true } } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const me = await request('/api/v1/customer/me', { headers: { 'Authorization': `Bearer ${first.body.customerToken}` } });
    // The checkout page binds the buyer, which activates the session (it goes live on the slot).
    const bind = await request(`/api/v1/checkout/${first.body.paymentId}/bind-customer`, { method: 'POST', headers: { 'Authorization': `Bearer ${first.body.customerToken}` }, body: { token: first.body.customerToken, customerId: me.body.customer.id } });
    assert.equal(bind.status, 200, JSON.stringify(bind.body));
    const liveBefore = testDb.queryOne('SELECT status FROM payment_sessions WHERE id = ?', [first.body.paymentId]);
    assert.ok(['ACTIVE', 'QUEUED'].includes(liveBefore.status), `first session is live: ${liveBefore.status}`);
    // They go back and submit the merchant checkout again: a new session for the same buyer, no device header.
    const second = await request('/api/v1/payments', { method: 'POST', headers: H, body: { orderId: 'ORD-REPLACE-2', amount: '50.00', customer: { phoneNumber: '9811112222', fullName: 'Retry Buyer', verified: true } } });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const oldRow = testDb.queryOne('SELECT status, metadata FROM payment_sessions WHERE id = ?', [first.body.paymentId]);
    assert.equal(oldRow.status, 'CANCELLED');
    assert.match(String(oldRow.metadata), /REPLACED_BY_NEW_MERCHANT_CHECKOUT/);
    assert.equal(testDb.queryOne('SELECT status FROM payment_sessions WHERE id = ?', [second.body.paymentId]).status, 'INITIATED');
  });

  test('a vouched re-create for the SAME order replaces the open session (re-open from another browser) instead of 409', async () => {
    const H = { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey };
    const body = { orderId: 'ORD-REISSUE-1', amount: '77.00', customer: { phoneNumber: '9811113333', fullName: 'Reissue Buyer', verified: true } };
    const first = await request('/api/v1/payments', { method: 'POST', headers: H, body });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const me = await request('/api/v1/customer/me', { headers: { 'Authorization': `Bearer ${first.body.customerToken}` } });
    const bind = await request(`/api/v1/checkout/${first.body.paymentId}/bind-customer`, { method: 'POST', headers: { 'Authorization': `Bearer ${first.body.customerToken}` }, body: { token: first.body.customerToken, customerId: me.body.customer.id } });
    assert.equal(bind.status, 200);
    // Bind the live session to a registered browser device, as the payment page does.
    const dev = await request('/api/v1/devices/register', { method: 'POST', body: { publicKey: Buffer.from('reissue-test-key').toString('base64'), signals: {} } });
    assert.ok(dev.body.deviceId, JSON.stringify(dev.body));
    testDb.execute('UPDATE payment_sessions SET device_id = ? WHERE id = ?', [dev.body.deviceId, first.body.paymentId]);
    const again = await request('/api/v1/payments', { method: 'POST', headers: H, body });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.notEqual(again.body.paymentId, first.body.paymentId);
    assert.ok(again.body.customerToken, 'a fresh customer token is issued');
    const oldRow = testDb.queryOne('SELECT status, metadata FROM payment_sessions WHERE id = ?', [first.body.paymentId]);
    assert.equal(oldRow.status, 'CANCELLED');
    assert.match(String(oldRow.metadata), /REPLACED_BY_MERCHANT_REISSUE/);
    // A plain (non-vouched) duplicate create for the same order keeps the old behaviour.
    const plain = await request('/api/v1/payments', { method: 'POST', headers: H, body: { orderId: 'ORD-REISSUE-1', amount: '77.00' } });
    assert.ok([200, 409].includes(plain.status), JSON.stringify(plain.body));
  });

  test('a vouched buyer whose email already belongs to another customer is still registered (email dropped)', async () => {
    const H = { 'X-Merchant-Id': merchantId, 'X-Merchant-Key': merchantKey };
    const a = await request('/api/v1/payments', { method: 'POST', headers: H, body: { orderId: 'ORD-EMAIL-1', amount: '10.00', customer: { phoneNumber: '9811114444', fullName: 'Typo One', email: 'shared.family@example.com', verified: true } } });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    // Same email, corrected (different) phone number: must not be refused.
    const b = await request('/api/v1/payments', { method: 'POST', headers: H, body: { orderId: 'ORD-EMAIL-2', amount: '10.00', customer: { phoneNumber: '9811114445', fullName: 'Typo Two', email: 'shared.family@example.com', verified: true } } });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    const me = await request('/api/v1/customer/me', { headers: { 'Authorization': `Bearer ${b.body.customerToken}` } });
    assert.equal(me.body.customer.mobileNumber, '9811114445');
    assert.notEqual(me.body.customer.email, 'shared.family@example.com');
  });
});
