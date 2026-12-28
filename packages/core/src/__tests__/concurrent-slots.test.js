import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PaymentStatus } from '@youpi/common';
import { AttributionEngine, PaymentVerificationPipeline, QueueEngine } from '../index.js';
import {
  Database,
  runMigrations,
  PaymentSessionRepository,
  ObservationRepository,
  SupportTicketRepository,
  AuditLogRepository,
  CustomerRepository,
  ReceivingAccountRepository,
  MerchantRepository
} from '@youpi/db';

/**
 * PAYMENT_MAX_CONCURRENT_SLOTS > 1: several customers pay at once on one VPA. Every live session
 * gets a distinct payable amount (order amount + paise suffix) so a bank alert identifies exactly one.
 */
describe('Concurrent payment slots with unique payable amounts', () => {
  let db, sessionRepo, obsRepo, ticketRepo, auditRepo, customerRepo, accountRepo, merchantRepo;
  let merchant, account, queueEngine, attributionEngine, pipeline, events;

  const mkSession = (orderId, amountPaise = 59900n) => sessionRepo.create({
    merchantId: merchant.id,
    receivingAccountId: account.id,
    orderId,
    amountPaise
  });

  beforeEach(() => {
    db = new Database({ inMemory: true });
    runMigrations(db);
    sessionRepo = new PaymentSessionRepository(db);
    obsRepo = new ObservationRepository(db);
    ticketRepo = new SupportTicketRepository(db);
    auditRepo = new AuditLogRepository(db);
    customerRepo = new CustomerRepository(db);
    accountRepo = new ReceivingAccountRepository(db);
    merchantRepo = new MerchantRepository(db);
    events = [];
    const eventEmitter = { emit: (event, payload) => events.push({ event, payload }) };

    merchant = merchantRepo.create({
      businessName: 'ThinkLayers', slug: 'thinklayers', contactEmail: 'ops@thinklayers.test',
      contactPhone: '9876500000', webhookUrl: 'http://localhost:6200/youpi/webhook', webhookSecret: 'whsec_test'
    });
    account = accountRepo.create({ merchantId: merchant.id, upiId: 'shop@okicici', payeeName: 'ThinkLayers', isActive: true });

    sessionRepo.maxConcurrentSlots = 3;
    queueEngine = new QueueEngine({ sessionRepo, accountRepo, eventEmitter, auditRepo, maxConcurrentSlots: 3, activeDurationMs: 300000, processingDurationMs: 30000 });
    attributionEngine = new AttributionEngine({ sessionRepo, obsRepo, ticketRepo, auditRepo, gracePeriodMs: 0, eventEmitter });
    pipeline = new PaymentVerificationPipeline({ db, sessionRepo, obsRepo, customerRepo, auditRepo, attributionEngine, eventEmitter, server: null });
  });

  afterEach(() => db.close());

  test('three same-amount customers go live at once with distinct payable amounts; the fourth queues', () => {
    const [s1, s2, s3, s4] = ['O1', 'O2', 'O3', 'O4'].map((o) => mkSession(o));
    const r1 = queueEngine.enqueueOrActivate(s1.id, account.id);
    const r2 = queueEngine.enqueueOrActivate(s2.id, account.id);
    const r3 = queueEngine.enqueueOrActivate(s3.id, account.id);
    const r4 = queueEngine.enqueueOrActivate(s4.id, account.id);

    assert.deepEqual([r1.status, r2.status, r3.status], [PaymentStatus.ACTIVE, PaymentStatus.ACTIVE, PaymentStatus.ACTIVE]);
    assert.deepEqual([r1.chargeAmountPaise, r2.chargeAmountPaise, r3.chargeAmountPaise], [59900n, 59901n, 59902n]);
    assert.equal(r4.status, PaymentStatus.QUEUED);
    assert.equal(r4.queuePosition, 1);

    const live = sessionRepo.findLiveSessions(account.id);
    assert.equal(live.length, 3);
    const sortedBig = (a) => [...a].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    assert.deepEqual(sortedBig(live.map((s) => s.chargeAmountPaise)), [59900n, 59901n, 59902n]);
    assert.deepEqual(live.map((s) => s.amountPaise), [59900n, 59900n, 59900n], 'order amount is untouched');
    assert.deepEqual([...live.map((s) => s.amountJitterPaise)].sort(), [0, 1, 2]);

    const acct = accountRepo.findById(account.id);
    assert.equal(acct.isSlotBusy, true);

    // Releasing one slot promotes the queued customer into it with a fresh distinct amount.
    sessionRepo.transitionToTerminal(s2.id, PaymentStatus.CANCELLED);
    const promoted = queueEngine.promoteAll(account.id);
    assert.equal(promoted.length, 1);
    assert.equal(promoted[0].id, s4.id);
    assert.equal(sessionRepo.findById(s4.id).status, PaymentStatus.ACTIVE);
    // 59901 was just used by a cancelled attempt, so the promoted session avoids it.
    assert.equal(sessionRepo.findById(s4.id).chargeAmountPaise, 59903n);
    assert.equal(accountRepo.findById(account.id).isSlotBusy, true);

    // Account only becomes free once every live session has ended.
    for (const id of [s1.id, s3.id, s4.id]) sessionRepo.transitionToTerminal(id, PaymentStatus.EXPIRED);
    assert.equal(accountRepo.findById(account.id).isSlotBusy, false);
    assert.equal(sessionRepo.findLiveSessions(account.id).length, 0);
  });

  test('a bank alert for ₹599.01 settles exactly the customer who was asked to pay ₹599.01', () => {
    const [s1, s2, s3] = ['P1', 'P2', 'P3'].map((o) => mkSession(o));
    for (const s of [s1, s2, s3]) queueEngine.enqueueOrActivate(s.id, account.id);
    assert.equal(sessionRepo.findById(s2.id).chargeAmountPaise, 59901n);

    const result = pipeline.process({
      source: 'SMS',
      receivingAccountId: account.id,
      rawText: 'A/c *0895 Credited for Rs:599.01 on 12-12-26 by UPI ref no 671100000002. -UNION BANK OF INDIA',
      observedAt: new Date()
    });
    assert.equal(result.status, 'VERIFIED', JSON.stringify(result.reason || result));
    assert.equal(sessionRepo.findById(s2.id).status, PaymentStatus.OBSERVED_SUCCESS);
    assert.equal(sessionRepo.findById(s1.id).status, PaymentStatus.ACTIVE, 'the ₹599.00 customer is untouched');
    assert.equal(sessionRepo.findById(s3.id).status, PaymentStatus.ACTIVE, 'the ₹599.02 customer is untouched');

    // The exact order amount paid by another customer settles the ₹599.00 session, not a random one.
    const second = pipeline.process({
      source: 'SMS',
      receivingAccountId: account.id,
      rawText: 'A/c *0895 Credited for Rs:599.00 on 12-12-26 by UPI ref no 671100000001. -UNION BANK OF INDIA',
      observedAt: new Date()
    });
    assert.equal(second.status, 'VERIFIED', JSON.stringify(second.reason || second));
    assert.equal(sessionRepo.findById(s1.id).status, PaymentStatus.OBSERVED_SUCCESS);
    assert.equal(sessionRepo.findById(s3.id).status, PaymentStatus.ACTIVE);

    // A payment of an amount nobody was asked to pay is not attributed to anyone.
    const stray = pipeline.process({
      source: 'SMS',
      receivingAccountId: account.id,
      rawText: 'A/c *0895 Credited for Rs:599.05 on 12-12-26 by UPI ref no 671100000005. -UNION BANK OF INDIA',
      observedAt: new Date()
    });
    assert.notEqual(stray.status, 'VERIFIED');
    assert.equal(sessionRepo.findById(s3.id).status, PaymentStatus.ACTIVE);
  });

  test('wait estimate accounts for N slots and the default single slot keeps classic behaviour', () => {
    for (const o of ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7']) queueEngine.enqueueOrActivate(mkSession(o).id, account.id);
    const cycle = Math.round((300000 + 30000) / 1000);
    const w1 = queueEngine.calculateEstimatedWaitSeconds(account.id, 1);
    const w4 = queueEngine.calculateEstimatedWaitSeconds(account.id, 4);
    assert.ok(w1 > 0 && w1 <= 300, `position 1 waits for the soonest slot: ${w1}`);
    assert.ok(w4 >= w1 + cycle - 1, `position 4 needs one more full cycle with 3 slots: ${w4} vs ${w1}`);

    // Classic mode: one slot, exact amounts, second customer queues.
    const classicRepo = new PaymentSessionRepository(db);
    const classic = new QueueEngine({ sessionRepo: classicRepo, accountRepo, eventEmitter: { emit() {} }, auditRepo });
    const account2 = accountRepo.create({ merchantId: merchant.id, upiId: 'classic@okicici', payeeName: 'Classic', isActive: false });
    const c1 = classicRepo.create({ merchantId: merchant.id, receivingAccountId: account2.id, orderId: 'C1', amountPaise: 10000n });
    const c2 = classicRepo.create({ merchantId: merchant.id, receivingAccountId: account2.id, orderId: 'C2', amountPaise: 10000n });
    const cr1 = classic.enqueueOrActivate(c1.id, account2.id);
    const cr2 = classic.enqueueOrActivate(c2.id, account2.id);
    assert.equal(cr1.status, PaymentStatus.ACTIVE);
    assert.equal(cr1.chargeAmountPaise, 10000n);
    assert.equal(cr2.status, PaymentStatus.QUEUED);
  });

  test('the database rejects two live sessions with the same payable amount even if the engine is bypassed', () => {
    const s1 = mkSession('D1');
    queueEngine.enqueueOrActivate(s1.id, account.id);
    assert.throws(() => {
      db.run(`INSERT INTO payment_sessions (id, merchant_id, receiving_account_id, order_id, amount_paise, charge_amount_paise, status)
              VALUES ('rogue', ?, ?, 'D2', 59900, 59900, 'ACTIVE')`, [merchant.id, account.id]);
    }, /UNIQUE constraint failed|idx_unique_live_charge_amount/);
  });
});
