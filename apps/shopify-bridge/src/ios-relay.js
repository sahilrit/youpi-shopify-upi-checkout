import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * iPhone SMS relay: lets an iOS Shortcuts automation act as the gateway's SMS observer.
 *
 *   iPhone (Shortcut: "when I receive a message from the bank") --POST /ios/sms--> bridge
 *   bridge pairs itself once as an observer device, signs the SMS with the device key and
 *   forwards it to the gateway's /api/v1/observers/sms, and sends the observer heartbeats
 *   that an iPhone cannot send on its own.
 */
export class IosSmsRelay {
  constructor({ ledger, config, logger, fetchImpl = fetch }) {
    this.ledger = ledger;
    this.config = config;
    this.log = logger || (() => {});
    this.fetch = fetchImpl;
    this.apiUrl = String(config.youpi.apiUrl || 'http://localhost:6100').replace(/\/+$/, '');
    this.secret = String(config.iosRelaySecret || '');
    this.heartbeatTimer = null;
    this.state = { paired: false, deviceId: null, lastSmsAt: null, lastHeartbeatAt: null, lastResult: null, lastError: null, relayed: 0 };
    this.recent = new Map(); // dedupe: hash -> ts
  }

  get enabled() { return this.secret.length >= 16; }

  authorized(req) {
    const h = String(req.headers['authorization'] || '');
    const presented = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-relay-secret'] || '').trim();
    if (!presented || presented.length !== this.secret.length) return false;
    return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(this.secret));
  }

  enrollmentSecret() {
    if (this.config.observerEnrollmentSecret) return this.config.observerEnrollmentSecret;
    const file = path.resolve(process.cwd(), 'data/.secrets/android_enrollment_secret');
    try { const v = fs.readFileSync(file, 'utf8').trim(); if (v) return v; } catch { /* fall through */ }
    return String(process.env.ANDROID_ENROLLMENT_SECRET || '').trim();
  }

  async ensurePaired() {
    const existing = this.ledger.getObserverDevice();
    if (existing?.deviceId && existing?.signingKey) {
      this.state.paired = true; this.state.deviceId = existing.deviceId;
      return existing;
    }
    const token = this.enrollmentSecret();
    if (!token) throw new Error('No observer enrollment secret available (ANDROID_ENROLLMENT_SECRET or data/.secrets/android_enrollment_secret).');
    const res = await this.fetch(`${this.apiUrl}/api/v1/observers/sms/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enrollmentToken: token, merchantId: this.config.youpi.merchantId || undefined, deviceName: 'iPhone SMS relay (Shortcuts)', deviceModel: 'iPhone via shopify-bridge', version: 'v1' })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Observer pairing failed [HTTP ${res.status}]: ${text.slice(0, 200)}`);
    const json = JSON.parse(text);
    if (!json.deviceId || !json.signingKey) throw new Error('Observer pairing returned no device credentials');
    this.ledger.saveObserverDevice({ deviceId: json.deviceId, signingKey: json.signingKey });
    this.state.paired = true; this.state.deviceId = json.deviceId;
    this.log(`iOS relay paired as observer device ${json.deviceId}`);
    return { deviceId: json.deviceId, signingKey: json.signingKey };
  }

  signedHeaders(device, rawBody) {
    const timestamp = String(Date.now());
    const signature = crypto.createHmac('sha256', device.signingKey).update(`${rawBody}:${timestamp}`, 'utf8').digest('hex');
    return { 'Content-Type': 'application/json', 'X-Device-Id': device.deviceId, 'X-Timestamp': timestamp, 'X-Signature': signature };
  }

  async heartbeat() {
    try {
      const device = await this.ensurePaired();
      const body = JSON.stringify({ deviceId: device.deviceId, source: 'ios-relay', ts: Date.now() });
      const res = await this.fetch(`${this.apiUrl}/api/v1/observers/heartbeat`, { method: 'POST', headers: this.signedHeaders(device, body), body });
      if (!res.ok) throw new Error(`heartbeat HTTP ${res.status}`);
      this.state.lastHeartbeatAt = new Date().toISOString();
      this.state.lastError = null;
    } catch (err) {
      this.state.lastError = err.message;
      this.log(`iOS relay heartbeat failed: ${err.message}`);
    }
  }

  start(intervalMs = 60_000) {
    if (!this.enabled || this.heartbeatTimer) return;
    this.heartbeat();
    // The gateway may still be booting when the bridge starts: retry early before settling
    // into the regular cadence, so the observer slot is live within seconds of a restart.
    for (const delay of [5_000, 15_000, 30_000]) {
      const t = setTimeout(() => { if (!this.state.paired || this.state.lastError) this.heartbeat(); }, delay);
      if (typeof t.unref === 'function') t.unref();
    }
    this.heartbeatTimer = setInterval(() => this.heartbeat(), intervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  stop() { if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; } }

  /** Forward one SMS to the gateway. Returns { status, body } of the gateway response. */
  async relaySms({ text, sender, receivedAt }) {
    const clean = String(text || '').trim();
    if (!clean) return { status: 400, body: { error: 'text is required' } };
    const key = crypto.createHash('sha256').update(clean).digest('hex');
    const now = Date.now();
    for (const [k, ts] of this.recent) if (now - ts > 15 * 60 * 1000) this.recent.delete(k);
    if (this.recent.has(key)) return { status: 200, body: { received: true, duplicate: true } };
    this.recent.set(key, now);

    const device = await this.ensurePaired();
    const observedAt = receivedAt && !Number.isNaN(Date.parse(receivedAt)) ? new Date(receivedAt).toISOString() : new Date().toISOString();
    const payload = JSON.stringify({ deviceId: device.deviceId, source: 'SMS', sender: String(sender || 'iPhone').slice(0, 64), body: clean.slice(0, 2000), observedAt, clientMessageId: key.slice(0, 32) });
    const res = await this.fetch(`${this.apiUrl}/api/v1/observers/sms`, { method: 'POST', headers: this.signedHeaders(device, payload), body: payload });
    const txt = await res.text();
    let body; try { body = JSON.parse(txt); } catch { body = { raw: txt.slice(0, 300) }; }
    this.state.lastSmsAt = new Date().toISOString();
    this.state.relayed += 1;
    this.state.lastResult = { status: res.status, ...(typeof body === 'object' ? { status_text: body.status || body.error || null } : {}) };
    this.log(`iOS relay forwarded SMS from ${sender || 'unknown'} -> gateway HTTP ${res.status} ${body.status || body.error || ''}`);
    return { status: res.status, body };
  }

  status() {
    return { enabled: this.enabled, ...this.state, apiUrl: this.apiUrl };
  }
}
