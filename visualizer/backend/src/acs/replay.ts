export type ReplayRejectCode = 'REPLAY_DETECTED' | 'TIMESTAMP_OUT_OF_WINDOW';

export interface ReplayCheckResult {
  ok: true;
  timestampMs: number;
}

export interface ReplayRejectResult {
  ok: false;
  code: ReplayRejectCode;
  reason: string;
}

export type ReplayOutcome = ReplayCheckResult | ReplayRejectResult;

interface SessionSeen {
  requestIds: Set<string>;
  requestOrder: string[];
  nonces: Set<string>;
  nonceOrder: string[];
}

export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * ACS §10.3 replay protection: rejects duplicate request_id or nonce per session
 * (REPLAY_DETECTED) and timestamps outside the configured skew window
 * (TIMESTAMP_OUT_OF_WINDOW).
 */
export class AcsReplayGuard {
  private readonly skewWindowMs: number;
  private readonly maxEntriesPerSession: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionSeen>();

  constructor(options: {
    skewWindowMs?: number;
    maxEntriesPerSession?: number;
    now?: () => number;
  } = {}) {
    this.skewWindowMs = options.skewWindowMs ?? 30_000;
    this.maxEntriesPerSession = Math.max(16, options.maxEntriesPerSession ?? 2048);
    this.now = options.now ?? (() => Date.now());
  }

  checkAndRecord(input: {
    sessionId: string;
    requestId: string;
    nonce?: string;
    timestamp: unknown;
  }): ReplayOutcome {
    const tsMs = parseTimestampMs(input.timestamp);
    if (tsMs === null) {
      return {
        ok: false,
        code: 'TIMESTAMP_OUT_OF_WINDOW',
        reason: 'missing or unparseable timestamp',
      };
    }
    const skew = Math.abs(this.now() - tsMs);
    if (skew > this.skewWindowMs) {
      return {
        ok: false,
        code: 'TIMESTAMP_OUT_OF_WINDOW',
        reason: `timestamp skew ${skew}ms exceeds ${this.skewWindowMs}ms window`,
      };
    }

    let seen = this.sessions.get(input.sessionId);
    if (!seen) {
      seen = {
        requestIds: new Set<string>(),
        requestOrder: [],
        nonces: new Set<string>(),
        nonceOrder: [],
      };
      this.sessions.set(input.sessionId, seen);
    }

    if (seen.requestIds.has(input.requestId)) {
      return {
        ok: false,
        code: 'REPLAY_DETECTED',
        reason: `duplicate request_id: ${input.requestId}`,
      };
    }
    if (input.nonce && seen.nonces.has(input.nonce)) {
      return {
        ok: false,
        code: 'REPLAY_DETECTED',
        reason: `duplicate nonce: ${input.nonce}`,
      };
    }

    seen.requestIds.add(input.requestId);
    seen.requestOrder.push(input.requestId);
    while (seen.requestOrder.length > this.maxEntriesPerSession) {
      const oldest = seen.requestOrder.shift();
      if (oldest !== undefined) seen.requestIds.delete(oldest);
    }

    if (input.nonce) {
      seen.nonces.add(input.nonce);
      seen.nonceOrder.push(input.nonce);
      while (seen.nonceOrder.length > this.maxEntriesPerSession) {
        const oldestNonce = seen.nonceOrder.shift();
        if (oldestNonce !== undefined) seen.nonces.delete(oldestNonce);
      }
    }

    return { ok: true, timestampMs: tsMs };
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
