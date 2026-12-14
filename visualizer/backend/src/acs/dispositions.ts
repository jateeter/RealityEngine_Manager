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
}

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
  private askSeq = 0;

  constructor(options: {
    defaultSessionExposureBudgetMs?: number;
    maxSingleDeferMs?: number;
    now?: () => number;
  } = {}) {
    this.defaultSessionExposureBudgetMs = Math.max(
      1,
      options.defaultSessionExposureBudgetMs ?? 60_000,
    );
    this.maxSingleDeferMs = Math.max(1, options.maxSingleDeferMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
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
  ): AcsNormalizedDecision {
    if (proposal.disposition === 'modify') {
      return {
        disposition: 'deny',
        reason: proposal.reason ?? 'MODIFY disposition is unsupported under RealityEngine ACS profile',
        reason_code: 'modify_unsupported',
      };
    }

    if (proposal.disposition === 'ask') {
      const askId = `acs-ask-${++this.askSeq}`;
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
      };
      this.asks.set(askId, rec);
      this.askOrder.push(askId);
      while (this.askOrder.length > 256) {
        const oldest = this.askOrder.shift();
        if (oldest) this.asks.delete(oldest);
      }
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
    return { status: 200, body: { success: true, ask: updated } };
  }
}
