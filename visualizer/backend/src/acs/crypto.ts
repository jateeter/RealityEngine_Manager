import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const GENESIS_PREV_HASH = '0'.repeat(64);

/**
 * Serialize a JSON value per RFC 8785 (JCS): UTF-16 key sort, `-0` -> `0`,
 * and finite-number enforcement.
 */
export function jcs(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('JCS does not permit non-finite numbers');
    }
    return Object.is(value, -0) || value === 0 ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Jcs(value: unknown): string {
  return createHash('sha256').update(jcs(value), 'utf8').digest('hex');
}

export function hmacSha256Raw(key: Buffer, msg: Buffer | string): Buffer {
  return createHmac('sha256', key).update(msg).digest();
}

export function hmacSha256Jcs(key: Buffer, value: unknown): string {
  return createHmac('sha256', key).update(jcs(value), 'utf8').digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  const al = Buffer.from((a ?? '').toLowerCase(), 'ascii');
  const bl = Buffer.from((b ?? '').toLowerCase(), 'ascii');
  return al.length === bl.length && timingSafeEqual(al, bl);
}

/**
 * Derive a 32-byte per-session HMAC-SHA256 key via RFC 5869 HKDF-SHA256
 * using empty/zero salt (32 zero bytes) and `info = sessionId` (ACS §10 / #387).
 */
export function deriveAcsSessionKey(masterKey: Buffer, sessionId: string): Buffer {
  const salt = Buffer.alloc(32, 0);
  const info = Buffer.from(sessionId, 'utf8');
  return Buffer.from(hkdfSync('sha256', masterKey, salt, info, 32));
}

export function generateMasterKey(): Buffer {
  return randomBytes(32);
}

/**
 * Sign any ACS envelope (including JSON-RPC errors and ServerHello) per D-039:
 * strips top-level `signature`, canonicalizes via RFC 8785 JCS, and attaches
 * lowercase hex HMAC-SHA256 `signature`.
 */
export function signAcsEnvelope<T extends Record<string, unknown>>(
  sessionKey: Buffer,
  envelope: T,
): T & { signature: string } {
  const unsigned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(envelope)) {
    if (k !== 'signature' && v !== undefined) {
      unsigned[k] = v;
    }
  }
  const signature = hmacSha256Jcs(sessionKey, unsigned);
  return { ...(unsigned as T), signature };
}

export function verifyAcsEnvelope(
  sessionKey: Buffer,
  envelope: Record<string, unknown>,
): boolean {
  const sig = envelope['signature'];
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) {
    return false;
  }
  const unsigned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(envelope)) {
    if (k !== 'signature' && v !== undefined) {
      unsigned[k] = v;
    }
  }
  const expected = hmacSha256Jcs(sessionKey, unsigned);
  return constantTimeHexEqual(sig, expected);
}

export interface InstanceVotePayload {
  voteId: string;
  instanceUuid: string;
  corpusDigest: string;
  contextDigest: string;
  verdict: string;
  chainHash: string;
}

/**
 * Sign a CI#929 instance verdict over JCS({ voteId, instanceUuid, corpusDigest, contextDigest, verdict, chainHash }).
 */
export function signInstanceVerdict(
  instanceKey: Buffer,
  vote: InstanceVotePayload,
): string {
  return hmacSha256Jcs(instanceKey, {
    voteId: vote.voteId,
    instanceUuid: vote.instanceUuid,
    corpusDigest: vote.corpusDigest,
    contextDigest: vote.contextDigest,
    verdict: vote.verdict,
    chainHash: vote.chainHash,
  });
}

export function verifyInstanceVerdict(
  instanceKey: Buffer,
  vote: InstanceVotePayload,
  signature: string,
): boolean {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) {
    return false;
  }
  const expected = signInstanceVerdict(instanceKey, vote);
  return constantTimeHexEqual(signature, expected);
}

export interface KlineHeaderRef {
  klineId: string;
  windowId?: string;
  headerHash?: string;
  instanceUuid?: string;
}

export interface AcsClock {
  instance: string;
  lamport: number;
  step: number;
}

export interface ContextEntryInput {
  requestHash: string;
  hook: string;
  disposition: string;
  reason: string;
  policyDigest: string;
  clock: AcsClock;
  entry: Record<string, unknown>;
  klineRef?: KlineHeaderRef;
}

export interface ContextEntry extends ContextEntryInput {
  seq: number;
  prevHash: string;
  chainHash: string;
  signature: string;
}

/**
 * Per-session hash-chained ContextEntry audit log (ACS §8.2 / §8.6, CI#930).
 */
export class AcsAuditChain {
  private readonly items: ContextEntry[] = [];

  append(sessionKey: Buffer, input: ContextEntryInput): ContextEntry {
    const seq = this.items.length;
    const prevHash = seq === 0 ? GENESIS_PREV_HASH : this.items[seq - 1].chainHash;
    const body = {
      seq,
      prevHash,
      requestHash: input.requestHash,
      hook: input.hook,
      disposition: input.disposition,
      reason: input.reason,
      policyDigest: input.policyDigest,
      clock: input.clock,
      entry: input.entry,
      ...(input.klineRef !== undefined ? { klineRef: input.klineRef } : {}),
    };
    const chainHash = sha256Jcs(body);
    const signature = hmacSha256Jcs(sessionKey, body);
    const full: ContextEntry = { ...body, chainHash, signature };
    this.items.push(full);
    return full;
  }

  headHash(): string {
    return this.items.length === 0
      ? GENESIS_PREV_HASH
      : this.items[this.items.length - 1].chainHash;
  }

  entries(): readonly ContextEntry[] {
    return this.items;
  }

  exportBundle(): { headHash: string; count: number; entries: readonly ContextEntry[] } {
    return {
      headHash: this.headHash(),
      count: this.items.length,
      entries: this.items,
    };
  }

  verify(sessionKey: Buffer): string[] {
    const errors: string[] = [];
    for (let i = 0; i < this.items.length; i += 1) {
      const rec = this.items[i];
      const expectedPrev = i === 0 ? GENESIS_PREV_HASH : this.items[i - 1].chainHash;
      if (rec.seq !== i) errors.push(`seq mismatch at index ${i}: got ${rec.seq}`);
      if (rec.prevHash !== expectedPrev) errors.push(`prevHash mismatch at seq ${i}`);
      const unsigned = {
        seq: rec.seq,
        prevHash: rec.prevHash,
        requestHash: rec.requestHash,
        hook: rec.hook,
        disposition: rec.disposition,
        reason: rec.reason,
        policyDigest: rec.policyDigest,
        clock: rec.clock,
        entry: rec.entry,
        ...(rec.klineRef !== undefined ? { klineRef: rec.klineRef } : {}),
      };
      if (!constantTimeHexEqual(rec.chainHash, sha256Jcs(unsigned))) {
        errors.push(`chainHash mismatch at seq ${i}`);
      }
      if (!constantTimeHexEqual(rec.signature, hmacSha256Jcs(sessionKey, unsigned))) {
        errors.push(`signature mismatch at seq ${i}`);
      }
    }
    return errors;
  }
}
