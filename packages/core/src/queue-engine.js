import { PaymentStatus } from '@youpi/common';

export class QueueEngine {
  /**
   * @param {{
   *   sessionRepo: import('@youpi/db').PaymentSessionRepository,
   *   accountRepo: import('@youpi/db').ReceivingAccountRepository,
   *   eventEmitter?: { emit: (event: string, payload: any) => void },
   *   auditRepo?: import('@youpi/db').AuditLogRepository,
   *   activeDurationMs?: number
   * }} options
   */
  constructor(options) {
    // Payment window used whenever a caller does not pass one (PAYMENT_ACTIVE_WINDOW_MS).
    this.activeDurationMs = options.activeDurationMs || 300000;
    // Verification window for a session that reached PROCESSING (PAYMENT_PROCESSING_WINDOW_MS).
    this.processingDurationMs = options.processingDurationMs || 30000;
    // Live sessions allowed per receiving account (PAYMENT_MAX_CONCURRENT_SLOTS); each gets a
    // distinct payable amount so bank alerts stay unambiguous. Default 1 = classic single slot.
    this.maxConcurrentSlots = clampSlots(options.maxConcurrentSlots);
    this.sessionRepo = options.sessionRepo;
    this.accountRepo = options.accountRepo;
    this.eventEmitter = options.eventEmitter || { emit: () => {} };
    this.auditRepo = options.auditRepo;
  }

  /**
   * Attempts to acquire an active slot or places the session into the queue.
   * @param {string} sessionId
   * @param {string} receivingAccountId
   * @param {number} [activeDurationMs] Defaults to the engine's configured payment window
   * @returns {{ status: string, queuePosition: number, expiresAt: Date | null }}
   */
  enqueueOrActivate(sessionId, receivingAccountId, activeDurationMs = this.activeDurationMs) {
    const result = this.sessionRepo.acquireSlotAtomic(sessionId, receivingAccountId, activeDurationMs, { maxConcurrent: this.maxConcurrentSlots });

    if (result.status === PaymentStatus.ACTIVE) {
      this.eventEmitter.emit('SESSION.ACTIVATED', {
        sessionId,
        receivingAccountId,
        expiresAt: result.expiresAt
      });

      if (this.auditRepo) {
        this.auditRepo.log({
          entityType: 'PAYMENT_SESSION',
          entityId: sessionId,
          action: 'PAYMENT_SLOT_ACTIVATED',
          actorType: 'SYSTEM',
          details: { receivingAccountId, expiresAt: result.expiresAt?.toISOString() }
        });
      }
    } else {
      this.eventEmitter.emit('SESSION.QUEUED', {
        sessionId,
        receivingAccountId,
        queuePosition: result.queuePosition
      });

      if (this.auditRepo) {
        this.auditRepo.log({
          entityType: 'PAYMENT_SESSION',
          entityId: sessionId,
          action: 'PAYMENT_ENQUEUED',
          actorType: 'SYSTEM',
          details: { receivingAccountId, queuePosition: result.queuePosition }
        });
      }
    }

    return result;
  }

  /**
   * Number of live (ACTIVE/PROCESSING) sessions on the account, stale ones expired in passing.
   */
  countLiveSessions(receivingAccountId) {
    if (typeof this.sessionRepo.findLiveSessions === 'function') {
      return this.sessionRepo.findLiveSessions(receivingAccountId).length;
    }
    return this.sessionRepo.findCurrentActiveOrProcessing(receivingAccountId) ? 1 : 0;
  }

  /**
   * Promotes the next queued session for a receiving account if a slot is free.
   * @param {string} receivingAccountId
   * @param {number} [activeDurationMs] Defaults to the engine's configured payment window
   * @returns {any | null} The newly activated session or null if queue is empty or all slots are busy
   */
  promoteNext(receivingAccountId, activeDurationMs = this.activeDurationMs) {
    if (this.countLiveSessions(receivingAccountId) >= this.maxConcurrentSlots) {
      return null; // Every slot is still owned
    }

    const nextQueued = this.sessionRepo.getNextQueuedSession(receivingAccountId);
    if (!nextQueued) {
      return null; // Queue is empty
    }

    // Atomically activate the queued session
    const res = this.sessionRepo.acquireSlotAtomic(nextQueued.id, receivingAccountId, activeDurationMs, { maxConcurrent: this.maxConcurrentSlots });
    if (res.status === PaymentStatus.ACTIVE) {
      // Re-index remaining queued sessions
      this.sessionRepo.reindexQueue(receivingAccountId);

      const activatedSession = this.sessionRepo.findById(nextQueued.id);

      this.eventEmitter.emit('SESSION.ACTIVATED', {
        sessionId: nextQueued.id,
        receivingAccountId,
        expiresAt: activatedSession.expiresAt
      });

      this.eventEmitter.emit('QUEUE.PROMOTED', {
        receivingAccountId,
        promotedSessionId: nextQueued.id
      });

      if (this.auditRepo) {
        this.auditRepo.log({
          merchantId: activatedSession.merchantId,
          entityType: 'PAYMENT_SESSION',
          entityId: nextQueued.id,
          action: 'QUEUE_PROMOTION_TO_ACTIVE',
          actorType: 'SYSTEM',
          details: { receivingAccountId, expiresAt: activatedSession.expiresAt?.toISOString() }
        });
      }

      return activatedSession;
    }

    return null;
  }

  /**
   * Promotes queued sessions until every free slot is used or the queue is empty.
   * @returns {any[]} The activated sessions in promotion order
   */
  promoteAll(receivingAccountId, activeDurationMs = this.activeDurationMs) {
    const promoted = [];
    for (let i = 0; i < this.maxConcurrentSlots; i++) {
      const session = this.promoteNext(receivingAccountId, activeDurationMs);
      if (!session) break;
      promoted.push(session);
    }
    return promoted;
  }

  /**
   * Calculates estimated wait time in seconds for a queued session.
   * @param {string} receivingAccountId
   * @param {number} queuePosition
   * @returns {number} Estimated seconds until activation
   */
  calculateEstimatedWaitSeconds(receivingAccountId, queuePosition) {
    if (queuePosition <= 0) return 0;

    // The soonest a slot can free up: the smallest remaining time among the live sessions.
    const live = typeof this.sessionRepo.findLiveSessions === 'function'
      ? this.sessionRepo.findLiveSessions(receivingAccountId)
      : [this.sessionRepo.findCurrentActiveOrProcessing(receivingAccountId)].filter(Boolean);
    const now = Date.now();
    let currentSlotRemaining = 0;
    if (live.length) {
      currentSlotRemaining = Math.min(...live.map((s) => {
        if (s.status === PaymentStatus.PROCESSING && s.processingExpiresAt) return Math.max(0, Math.ceil((s.processingExpiresAt.getTime() - now) / 1000));
        if (s.status === PaymentStatus.ACTIVE && s.expiresAt) return Math.max(0, Math.ceil((s.expiresAt.getTime() - now) / 1000));
        return 0;
      }));
    }

    // Average per queued cycle: the configured active window plus the processing window.
    // Deriving it keeps the estimate correct when PAYMENT_ACTIVE_WINDOW_MS is changed.
    // With N concurrent slots, N queued sessions are promoted per cycle.
    const CYCLE_DURATION_SECONDS = Math.round((this.activeDurationMs + this.processingDurationMs) / 1000);
    const precedingCycles = Math.floor((queuePosition - 1) / this.maxConcurrentSlots);

    return currentSlotRemaining + precedingCycles * CYCLE_DURATION_SECONDS;
  }
}

function clampSlots(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(100, Math.floor(n));
}
