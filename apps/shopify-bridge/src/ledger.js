import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Durable local state for the bridge: the Shopify orders we have seen, the YOUPI
 * session attached to each, webhook delivery receipts (replay protection) and the
 * mark-as-paid claims (idempotency across retries and process restarts).
 */
export class BridgeLedger {
  constructor(filePath) {
    if (filePath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS shopify_orders (
        order_id TEXT PRIMARY KEY,
        order_gid TEXT NOT NULL,
        order_number INTEGER NOT NULL,
        order_name TEXT NOT NULL,
        total_paise INTEGER NOT NULL,
        currency TEXT NOT NULL,
        financial_status TEXT NOT NULL,
        gateway TEXT,
        status_url TEXT,
        email TEXT,
        phone TEXT,
        confirmation_number TEXT,
        youpi_payment_id TEXT,
        youpi_status TEXT,
        youpi_utr TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shopify_orders_number ON shopify_orders (order_number);
      CREATE TABLE IF NOT EXISTS webhook_receipts (
        delivery_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkouts (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        items TEXT NOT NULL,
        contact TEXT,
        address TEXT,
        shipping TEXT,
        totals TEXT,
        draft_gid TEXT,
        draft_id TEXT,
        draft_name TEXT,
        total_paise INTEGER,
        currency TEXT,
        youpi_payment_id TEXT,
        youpi_status TEXT,
        youpi_utr TEXT,
        order_gid TEXT,
        order_id TEXT,
        order_name TEXT,
        status_page_url TEXT,
        return_to TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkouts_draft ON checkouts (draft_id);
      CREATE TABLE IF NOT EXISTS observer_device (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        device_id TEXT NOT NULL,
        signing_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paid_claims (
        order_id TEXT PRIMARY KEY,
        delivery_id TEXT,
        event_type TEXT NOT NULL,
        utr TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS utr_claims (
        id INTEGER PRIMARY KEY,
        checkout_id TEXT NOT NULL,
        utr TEXT NOT NULL,
        utr_norm TEXT NOT NULL UNIQUE,
        order_gid TEXT,
        order_name TEXT,
        created_at TEXT NOT NULL,
        verified_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_utr_claims_checkout ON utr_claims (checkout_id);
    `);
    // Columns added after the first release: the live DB already exists, so ALTER in place.
    this._ensureColumn('checkouts', 'claimed_utr', 'TEXT');
  }

  _ensureColumn(table, column, type) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  upsertOrder(order) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO shopify_orders (
        order_id, order_gid, order_number, order_name, total_paise, currency, financial_status,
        gateway, status_url, email, phone, confirmation_number, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id) DO UPDATE SET
        order_gid = excluded.order_gid,
        order_number = excluded.order_number,
        order_name = excluded.order_name,
        total_paise = excluded.total_paise,
        currency = excluded.currency,
        financial_status = excluded.financial_status,
        gateway = COALESCE(excluded.gateway, shopify_orders.gateway),
        status_url = COALESCE(excluded.status_url, shopify_orders.status_url),
        email = COALESCE(excluded.email, shopify_orders.email),
        phone = COALESCE(excluded.phone, shopify_orders.phone),
        confirmation_number = COALESCE(excluded.confirmation_number, shopify_orders.confirmation_number),
        updated_at = excluded.updated_at
    `).run(
      String(order.orderId), order.orderGid, Number(order.orderNumber), order.orderName,
      Number(order.totalPaise), order.currency, order.financialStatus,
      order.gateway ?? null, order.statusUrl ?? null, order.email ?? null, order.phone ?? null,
      order.confirmationNumber ?? null, now, now
    );
    return this.findOrder(order.orderId);
  }

  findOrder(orderId) {
    return this._row(this.db.prepare('SELECT * FROM shopify_orders WHERE order_id = ?').get(String(orderId)));
  }

  findOrderByNumber(orderNumber) {
    return this._row(this.db.prepare('SELECT * FROM shopify_orders WHERE order_number = ? ORDER BY created_at DESC LIMIT 1').get(Number(orderNumber)));
  }

  setFinancialStatus(orderId, financialStatus) {
    this.db.prepare('UPDATE shopify_orders SET financial_status = ?, updated_at = ? WHERE order_id = ?')
      .run(financialStatus, new Date().toISOString(), String(orderId));
  }

  attachPayment(orderId, paymentId, status) {
    this.db.prepare('UPDATE shopify_orders SET youpi_payment_id = ?, youpi_status = ?, updated_at = ? WHERE order_id = ?')
      .run(paymentId, status, new Date().toISOString(), String(orderId));
  }

  recordOutcome(orderId, status, utr) {
    this.db.prepare('UPDATE shopify_orders SET youpi_status = ?, youpi_utr = COALESCE(?, youpi_utr), updated_at = ? WHERE order_id = ?')
      .run(status, utr || null, new Date().toISOString(), String(orderId));
  }

  receiptSeen(deliveryId) {
    return Boolean(this.db.prepare('SELECT delivery_id FROM webhook_receipts WHERE delivery_id = ?').get(deliveryId));
  }

  noteReceipt(deliveryId, eventType, orderId) {
    this.db.prepare('INSERT OR IGNORE INTO webhook_receipts (delivery_id, event_type, order_id, created_at) VALUES (?, ?, ?, ?)')
      .run(deliveryId, eventType, orderId ? String(orderId) : null, new Date().toISOString());
  }

  /** Returns true exactly once per order: the caller that wins performs the mark-as-paid. */
  claimPaid(orderId, deliveryId, eventType, utr) {
    const result = this.db.prepare('INSERT OR IGNORE INTO paid_claims (order_id, delivery_id, event_type, utr, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(orderId), deliveryId || null, eventType, utr || null, new Date().toISOString());
    return Number(result.changes) === 1;
  }

  releasePaidClaim(orderId) {
    this.db.prepare('DELETE FROM paid_claims WHERE order_id = ?').run(String(orderId));
  }

  isPaidClaimed(orderId) {
    return Boolean(this.db.prepare('SELECT order_id FROM paid_claims WHERE order_id = ?').get(String(orderId)));
  }

  // ---- pay-first checkouts ----
  createCheckout({ id, items, returnTo }) {
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO checkouts (id, status, items, return_to, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'cart', JSON.stringify(items), returnTo || null, now, now);
    return this.findCheckout(id);
  }

  findCheckout(id) {
    return this._checkout(this.db.prepare('SELECT * FROM checkouts WHERE id = ?').get(String(id)));
  }

  findCheckoutByPaymentId(paymentId) {
    if (!paymentId) return null;
    const row = this.db.prepare('SELECT * FROM checkouts WHERE youpi_payment_id = ? ORDER BY created_at DESC LIMIT 1').get(String(paymentId));
    return row ? this._checkout(row) : null;
  }

  findCheckoutByDraftId(draftId) {
    return this._checkout(this.db.prepare('SELECT * FROM checkouts WHERE draft_id = ? ORDER BY created_at DESC LIMIT 1').get(String(draftId)));
  }

  updateCheckout(id, fields) {
    const map = {
      status: 'status', items: 'items', contact: 'contact', address: 'address', shipping: 'shipping', totals: 'totals',
      draftGid: 'draft_gid', draftId: 'draft_id', draftName: 'draft_name', totalPaise: 'total_paise', currency: 'currency',
      youpiPaymentId: 'youpi_payment_id', youpiStatus: 'youpi_status', youpiUtr: 'youpi_utr',
      orderGid: 'order_gid', orderId: 'order_id', orderName: 'order_name', statusPageUrl: 'status_page_url',
      returnTo: 'return_to', lastError: 'last_error', claimedUtr: 'claimed_utr'
    };
    const sets = []; const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!(k in map)) continue;
      sets.push(`${map[k]} = ?`);
      vals.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : (v === undefined ? null : v));
    }
    if (!sets.length) return this.findCheckout(id);
    sets.push('updated_at = ?'); vals.push(new Date().toISOString()); vals.push(String(id));
    this.db.prepare(`UPDATE checkouts SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.findCheckout(id);
  }

  _checkout(row) {
    if (!row) return null;
    const j = (v) => { if (v == null) return null; try { return JSON.parse(v); } catch { return null; } };
    return {
      id: row.id, status: row.status, items: j(row.items) || [], contact: j(row.contact), address: j(row.address),
      shipping: j(row.shipping), totals: j(row.totals), draftGid: row.draft_gid, draftId: row.draft_id, draftName: row.draft_name,
      totalPaise: row.total_paise == null ? null : Number(row.total_paise), currency: row.currency,
      youpiPaymentId: row.youpi_payment_id, youpiStatus: row.youpi_status, youpiUtr: row.youpi_utr,
      orderGid: row.order_gid, orderId: row.order_id, orderName: row.order_name, statusPageUrl: row.status_page_url,
      returnTo: row.return_to, lastError: row.last_error, claimedUtr: row.claimed_utr ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at
    };
  }

  // ---- customer UTR claims ("I have paid") ----
  /** Records the UTR a customer typed for a checkout. Throws on a duplicate utr_norm (UNIQUE). */
  recordUtrClaim({ checkoutId, utr, utrNorm, orderGid = null, orderName = null }) {
    this.db.prepare('INSERT INTO utr_claims (checkout_id, utr, utr_norm, order_gid, order_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(String(checkoutId), String(utr), String(utrNorm), orderGid, orderName, new Date().toISOString());
    return this.findUtrClaim(utrNorm);
  }

  findUtrClaim(utrNorm) {
    return this._utrClaim(this.db.prepare('SELECT * FROM utr_claims WHERE utr_norm = ?').get(String(utrNorm)));
  }

  findUtrClaimByCheckout(checkoutId) {
    return this._utrClaim(this.db.prepare('SELECT * FROM utr_claims WHERE checkout_id = ? ORDER BY created_at DESC LIMIT 1').get(String(checkoutId)));
  }

  markUtrClaimVerified(utrNorm) {
    this.db.prepare('UPDATE utr_claims SET verified_at = COALESCE(verified_at, ?) WHERE utr_norm = ?')
      .run(new Date().toISOString(), String(utrNorm));
    return this.findUtrClaim(utrNorm);
  }

  _utrClaim(row) {
    if (!row) return null;
    return {
      id: Number(row.id), checkoutId: row.checkout_id, utr: row.utr, utrNorm: row.utr_norm,
      orderGid: row.order_gid, orderName: row.order_name, createdAt: row.created_at, verifiedAt: row.verified_at
    };
  }

  getObserverDevice() {
    const r = this.db.prepare('SELECT device_id, signing_key FROM observer_device WHERE id = 1').get();
    return r ? { deviceId: r.device_id, signingKey: r.signing_key } : null;
  }

  saveObserverDevice({ deviceId, signingKey }) {
    this.db.prepare('INSERT INTO observer_device (id, device_id, signing_key, created_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, signing_key = excluded.signing_key')
      .run(deviceId, signingKey, new Date().toISOString());
  }

  close() { this.db.close(); }

  _row(row) {
    if (!row) return null;
    return {
      orderId: row.order_id,
      orderGid: row.order_gid,
      orderNumber: Number(row.order_number),
      orderName: row.order_name,
      totalPaise: Number(row.total_paise),
      currency: row.currency,
      financialStatus: row.financial_status,
      gateway: row.gateway,
      statusUrl: row.status_url,
      email: row.email,
      phone: row.phone,
      confirmationNumber: row.confirmation_number,
      youpiPaymentId: row.youpi_payment_id,
      youpiStatus: row.youpi_status,
      youpiUtr: row.youpi_utr,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }
}
