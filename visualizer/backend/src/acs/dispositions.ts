import { randomUUID } from 'crypto';
import type { AskLedger, AskLedgerEvent } from './ask-review.js';

export type AcsDisposition = 'allow' | 'deny' | 'ask' | 'defer' | 'modify';
export type ResolvedAcsDisposition = 'allow' | 'deny' | 'ask' | 'defer';

export interface AcsDecisionProposal {
  disposition: AcsDisposition;
  reason?: string;
  reason_code?: string;
  requested_defer_ms?: number;
  preparer?: string;
}

export interface AcsNormalizedDecision {
  disposition: ResolvedAcsDisposition;
  reason: string;
  reason_code: string;
  ask_id?: string;
  resolution_timeout_ms?: number;
  timeout_decision?: 'deny';
  remaining_exposure_budget_ms?: number;
}

export interface AcsAskRecord {
  askId: string;
  sessionId: string;
  requestId: string;
  hook: string;
  preparer: string;
  reason: string;
  status: 'pending' | 'approved' | 'denied';
  approver?: string;
  resolutionReason?: string;
  createdAt: number;
  resolvedAt?: number;
  /** SHA-256 of the RFC 8785 form of {hook, request, caller} (RealityEngine_CI#1187). */
  requestS256?: string;
  /** Where it is decided: the lifecycle review, or Manager's own route (#473) when none is configured. */
  review?: 'lifecycle' | 'local';
  /** Registered with the lifecycle; false until it answered. */
  registered?: boolean;
  /** The retry this approval admitted, once (RealityEngine_CI#1187). */
  consumedAt?: number;
  receiptId?: string;
}

const MAX_ASKS = 256;

export interface AskResolutionResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Enforces OWASP ACS v0.1.5 + owner-ruled dispositions (#388):
 * - MODIFY is always unsupported -> DENY with reason_code `modify_unsupported`
 * - ASK registers pending ask & requires distinct authenticated approver (GOV07)
 * - DEFER carries resolution_timeout_ms + timeout_decision `deny`, capped by session exposure budget
 */
export class AcsDispositionEngine {
  private readonly defaultSessionExposureBudgetMs: number;
  private readonly maxSingleDeferMs: number;
  private readonly now: () => number;
  private readonly remainingBudgetBySession = new Map<string, number>();
  private readonly asks = new Map<string, AcsAskRecord>();
  private readonly askOrder: string[] = [];
  private readonly ledger: AskLedger | null;
  private readonly lifecycleReview: boolean;

  constructor(options: {
    defaultSessionExposureBudgetMs?: number;
    maxSingleDeferMs?: number;
    now?: () => number;
    /** Where asks persist (RealityEngine_CI#1187); without one they live in memory only. */
    ledger?: AskLedger | null;
    /** Whether the lifecycle hosts the review: then Manager's own route decides nothing. */
    lifecycleReview?: boolean;
  } = {}) {
    this.defaultSessionExposureBudgetMs = Math.max(
      1,
      options.defaultSessionExposureBudgetMs ?? 60_000,
    );
    this.maxSingleDeferMs = Math.max(1, options.maxSingleDeferMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
    this.ledger = options.ledger ?? null;
    this.lifecycleReview = options.lifecycleReview ?? false;
    if (this.ledger) this.restore(this.ledger);
  }

  /** Rebuilds the asks from the ledger: what was pending before a restart still is. */
  private restore(ledger: AskLedger): void {
    const isLive = (events: AskLedgerEvent[]): Set<string> => {
      const state = new Map<string, { status: string; consumed: boolean }>();
      for (const e of events) {
        if (e.type === 'ask.created') state.set(e.askId, { status: 'pending', consumed: false });
        const st = state.get(e.askId);
        if (!st) continue;
        if (e.type === 'ask.resolved') st.status = String(e['status']);
        if (e.type === 'ask.consumed') st.consumed = true;
      }
      return new Set([...state].filter(([, st]) => st.status === 'pending' || (st.status === 'approved' && !st.consumed)).map(([id]) => id));
    };
    for (const e of ledger.load(isLive)) {
      if (e.type === 'ask.created') {
        const rec = e['ask'] as AcsAskRecord;
        this.remember({ ...rec });
        continue;
      }
      const rec = this.asks.get(e.askId);
      if (!rec) continue;
      if (e.type === 'ask.reviewed') rec.registered = true;
      if (e.type === 'ask.resolved') {
        rec.status = e['status'] as AcsAskRecord['status'];
        rec.approver = e['approver'] as string | undefined;
        rec.resolvedAt = e.at;
        if (typeof e['resolutionReason'] === 'string') rec.resolutionReason = e['resolutionReason'];
        if (typeof e['receiptId'] === 'string') rec.receiptId = e['receiptId'];
      }
      if (e.type === 'ask.consumed') rec.consumedAt = e.at;
    }
  }

  private record(event: Omit<AskLedgerEvent, 'at'> & { at?: number }): void {
    this.ledger?.append({ at: this.now(), ...event } as AskLedgerEvent);
  }

  private remember(rec: AcsAskRecord): void {
    this.asks.set(rec.askId, rec);
    this.askOrder.push(rec.askId);
    // Memory is bounded; what is still live (pending, or approved and unused)
    // goes last, and the ledger keeps every live ask across a restart.
    while (this.askOrder.length > MAX_ASKS) {
      const idx = this.askOrder.findIndex((id) => {
        const r = this.asks.get(id);
        return !r || r.status === 'denied' || r.consumedAt !== undefined;
      });
      const [oldest] = this.askOrder.splice(idx >= 0 ? idx : 0, 1);
      if (oldest) this.asks.delete(oldest);
    }
  }

  remainingExposureBudgetMs(sessionId: string): number {
    if (!this.remainingBudgetBySession.has(sessionId)) {
      this.remainingBudgetBySession.set(sessionId, this.defaultSessionExposureBudgetMs);
    }
    return this.remainingBudgetBySession.get(sessionId)!;
  }

  apply(
    sessionId: string,
    requestId: string,
    hook: string,
    proposal: AcsDecisionProposal,
    fallbackPreparer = 'guardian-agent',
    context: { requestS256?: string } = {},
  ): AcsNormalizedDecision {
    if (proposal.disposition === 'modify') {
      return {
        disposition: 'deny',
        reason: proposal.reason ?? 'MODIFY disposition is unsupported under RealityEngine ACS profile',
        reason_code: 'modify_unsupported',
      };
    }

    if (proposal.disposition === 'ask') {
      // Unique across restarts: the lifecycle registers an askId once.
      const askId = `acs-ask-${randomUUID()}`;
      const reason = proposal.reason ?? 'requires-distinct-approver';
      const preparer = proposal.preparer && proposal.preparer.length > 0
        ? proposal.preparer
        : fallbackPreparer;
      const rec: AcsAskRecord = {
        askId,
        sessionId,
        requestId,
        hook,
        preparer,
        reason,
        status: 'pending',
        createdAt: this.now(),
        review: this.lifecycleReview ? 'lifecycle' : 'local',
        ...(context.requestS256 ? { requestS256: context.requestS256 } : {}),
      };
      this.remember(rec);
      this.record({ type: 'ask.created', askId, ask: rec });
      return {
        disposition: 'ask',
        reason,
        reason_code: proposal.reason_code ?? 'requires_approval',
        ask_id: askId,
      };
    }

    if (proposal.disposition === 'defer') {
      const remaining = this.remainingExposureBudgetMs(sessionId);
      if (remaining <= 0) {
        return {
          disposition: 'deny',
          reason: 'Session defer exposure budget exhausted',
          reason_code: 'exposure_budget_exhausted',
          remaining_exposure_budget_ms: 0,
        };
      }
      const requested =
        typeof proposal.requested_defer_ms === 'number' && proposal.requested_defer_ms > 0
          ? proposal.requested_defer_ms
          : this.maxSingleDeferMs;
      const granted = Math.min(requested, this.maxSingleDeferMs, remaining);
      const nextRemaining = remaining - granted;
      this.remainingBudgetBySession.set(sessionId, nextRemaining);
      return {
        disposition: 'defer',
        reason: proposal.reason ?? 'deferred_pending_exposure_window',
        reason_code: proposal.reason_code ?? 'deferred',
        resolution_timeout_ms: granted,
        timeout_decision: 'deny',
        remaining_exposure_budget_ms: nextRemaining,
      };
    }

    if (proposal.disposition === 'allow') {
      return {
        disposition: 'allow',
        reason: proposal.reason ?? 'allowed',
        reason_code: proposal.reason_code ?? 'allow',
      };
    }

    return {
      disposition: 'deny',
      reason: proposal.reason ?? 'denied',
      reason_code: proposal.reason_code ?? 'policy_denied',
    };
  }

  listAsks(statusFilter?: string): AcsAskRecord[] {
    const out: AcsAskRecord[] = [];
    for (const id of this.askOrder) {
      const rec = this.asks.get(id);
      if (!rec) continue;
      if (statusFilter && rec.status !== statusFilter) continue;
      out.push({ ...rec });
    }
    return out;
  }

  getAsk(askId: string): AcsAskRecord | undefined {
    const rec = this.asks.get(askId);
    return rec ? { ...rec } : undefined;
  }

  /** Pending asks the lifecycle has not acknowledged yet, to register again. */
  unregistered(): AcsAskRecord[] {
    return this.listAsks('pending').filter((r) => r.review === 'lifecycle' && !r.registered);
  }

  markRegistered(askId: string): void {
    const rec = this.asks.get(askId);
    if (!rec || rec.registered) return;
    rec.registered = true;
    this.record({ type: 'ask.reviewed', askId });
  }

  /** The lifecycle's verified decision, recorded once. */
  recordLifecycleDecision(askId: string, decision: 'approve' | 'deny', approver: string, receiptId: string): void {
    const rec = this.asks.get(askId);
    if (!rec || rec.status !== 'pending') return;
    rec.status = decision === 'approve' ? 'approved' : 'denied';
    rec.approver = approver;
    rec.resolvedAt = this.now();
    rec.receiptId = receiptId;
    this.record({ type: 'ask.resolved', askId, status: rec.status, approver, receiptId });
  }

  /** Marks an approval used; false when it already was. */
  consume(askId: string): boolean {
    const rec = this.asks.get(askId);
    if (!rec || rec.status !== 'approved' || rec.consumedAt !== undefined) return false;
    rec.consumedAt = this.now();
    this.record({ type: 'ask.consumed', askId });
    return true;
  }

  resolveAsk(
    askId: string,
    body: { decision?: unknown; approver?: unknown; reason?: unknown },
  ): AskResolutionResult {
    const decision = typeof body.decision === 'string' ? body.decision : '';
    const approver = typeof body.approver === 'string' ? body.approver.trim() : '';
    const resReason = typeof body.reason === 'string' ? body.reason.trim() : '';

    if ((decision !== 'approve' && decision !== 'deny') || approver.length === 0) {
      return {
        status: 400,
        body: { error: "decision ('approve'|'deny') and non-empty approver are required" },
      };
    }

    const existing = this.asks.get(askId);
    if (!existing) {
      return { status: 404, body: { error: 'Ask not found' } };
    }
    if (existing.review === 'lifecycle') {
      return { status: 409, body: { error: 'this ask is decided in the lifecycle review (RealityEngine_CI#1187), by a signed-in reviewer' } };
    }
    if (existing.status !== 'pending') {
      return { status: 409, body: { error: 'Ask already resolved' } };
    }
    // GOV07: Approver must be distinct from the preparer/initiator.
    if (approver === existing.preparer) {
      return { status: 403, body: { error: 'approver must differ from preparer' } };
    }

    const updated: AcsAskRecord = {
      ...existing,
      status: decision === 'approve' ? 'approved' : 'denied',
      approver,
      resolvedAt: this.now(),
      ...(resReason ? { resolutionReason: resReason } : {}),
    };
    this.asks.set(askId, updated);
    this.record({ type: 'ask.resolved', askId, status: updated.status, approver,
      ...(resReason ? { resolutionReason: resReason } : {}) });
    return { status: 200, body: { success: true, ask: updated } };
  }
}
