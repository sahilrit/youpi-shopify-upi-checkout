import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { ShopifyBridgeServer } from '../server.js';
import { BridgeLedger } from '../ledger.js';

const RELAY_SECRET = 'ios_relay_secret_0123456789abcdef';
const ENROLL = 'enrollment_secret_for_tests_32chars';
const readRaw = (req) => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });

describe('iPhone SMS relay (observer)', () => {
  let gateway, bridge, bridgeServer, bridgeUrl;
  const calls = [];
  const SIGNING_KEY = crypto.randomBytes(32).toString('hex');

  before(async () => {
    gateway = await new Promise(resolve => {
      const s = http.createServer(async (req, res) => {
        const raw = await readRaw(req);
        const entry = { url: req.url, headers: req.headers, raw };
        calls.push(entry);
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/v1/observers/sms/pair') {
          const b = JSON.parse(raw);
          if (b.enrollmentToken !== ENROLL) { res.writeHead(401); return res.end('{"error":"bad token"}'); }
          return res.end(JSON.stringify({ success: true, deviceId: 'dev_ios_1', signingKey: SIGNING_KEY }));
        }
        // signed routes: verify HMAC(body:timestamp)
        const sig = crypto.createHmac('sha256', SIGNING_KEY).update(`${raw}:${req.headers['x-timestamp']}`, 'utf8').digest('hex');
        if (req.headers['x-device-id'] !== 'dev_ios_1' || sig !== req.headers['x-signature']) { res.writeHead(401); return res.end('{"error":"bad signature"}'); }
        if (req.url === '/api/v1/observers/heartbeat') return res.end('{"status":"HEARTBEAT_ACK"}');
        if (req.url === '/api/v1/observers/sms') return res.end(JSON.stringify({ status: 'VERIFIED', amountPaise: '100', reference: '612345678901' }));
        res.writeHead(404); res.end('{}');
      });
      s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
    });
    bridge = new ShopifyBridgeServer({
      ledger: new BridgeLedger(':memory:'), shopDomain: 'x.myshopify.com', webhookSecret: 'w', adminAccessToken: 'shpat', adminApiBase: gateway.url,
      youpiApiUrl: gateway.url, youpiMerchantId: 'm', youpiApiKey: 'k', youpiWebhookSecret: 's',
      iosRelaySecret: RELAY_SECRET, observerEnrollmentSecret: ENROLL, logger: () => {}
    });
    bridgeServer = bridge.createServer();
    await new Promise(r => bridgeServer.listen(0, '127.0.0.1', r));
    bridgeUrl = `http://127.0.0.1:${bridgeServer.address().port}`;
  });
  after(async () => { bridge.close(); await new Promise(r => bridgeServer.close(r)); gateway.server.close(); });

  test('rejects requests without the relay secret', async () => {
    const res = await fetch(`${bridgeUrl}/ios/sms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x' }) });
    assert.equal(res.status, 401);
    const res2 = await fetch(`${bridgeUrl}/ios/status`, { headers: { Authorization: 'Bearer wrong_secret_wrong_secret_wrong' } });
    assert.equal(res2.status, 401);
  });

  test('pairs once, signs and forwards the SMS, dedupes repeats', async () => {
    const sms = 'Dear Customer, Acct XX123 is credited with Rs 1.00 on 11-Dec-26 from thinklayer@ptaxis. UPI:612345678901-ICICI Bank.';
    const res = await fetch(`${bridgeUrl}/ios/sms`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RELAY_SECRET}` }, body: JSON.stringify({ text: sms, sender: 'AD-ICICIB', receivedAt: new Date().toISOString() }) });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.relayed, true);
    assert.equal(json.gateway.status, 'VERIFIED');
    assert.equal(calls.filter(c => c.url === '/api/v1/observers/sms/pair').length, 1, 'paired exactly once');
    const fwd = calls.find(c => c.url === '/api/v1/observers/sms');
    const body = JSON.parse(fwd.raw);
    assert.equal(body.body, sms);
    assert.equal(body.sender, 'AD-ICICIB');
    assert.equal(body.source, 'SMS');
    assert.ok(bridge.ledger.getObserverDevice().deviceId === 'dev_ios_1');

    // same SMS again (Shortcuts double-fire) -> deduped, not forwarded twice
    const again = await fetch(`${bridgeUrl}/ios/sms`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RELAY_SECRET}` }, body: JSON.stringify({ text: sms, sender: 'AD-ICICIB' }) });
    assert.equal((await again.json()).gateway.duplicate, true);
    assert.equal(calls.filter(c => c.url === '/api/v1/observers/sms').length, 1);

    // form-encoded body (Shortcuts "Form" mode) also works
    const form = await fetch(`${bridgeUrl}/ios/sms`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${RELAY_SECRET}` }, body: new URLSearchParams({ text: sms + ' (2)', sender: 'ICICIB' }).toString() });
    assert.equal((await form.json()).relayed, true);
  });

  test('heartbeat is signed with the paired device key and status reports it', async () => {
    await bridge.iosRelay.heartbeat();
    const hb = calls.filter(c => c.url === '/api/v1/observers/heartbeat');
    assert.equal(hb.length, 1);
    const st = await (await fetch(`${bridgeUrl}/ios/status`, { headers: { Authorization: `Bearer ${RELAY_SECRET}` } })).json();
    assert.equal(st.paired, true);
    assert.ok(st.lastHeartbeatAt);
    assert.ok(st.lastSmsAt);
    assert.equal(st.lastError, null);
    const health = await (await fetch(`${bridgeUrl}/health`)).json();
    assert.equal(health.iosRelay.paired, true);
  });
});
