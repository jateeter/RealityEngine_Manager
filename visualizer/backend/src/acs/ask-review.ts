// ACS asks under review (RealityEngine_CI#1187; owner, 2026-12-26: design 2,
// the asset-storage lifecycle hosts the review).
//
// When the Guardian decides `ask`, it binds the ask to the call with
// requestS256, the SHA-256 of the RFC 8785 form of {hook, request, caller}, keeps
// it in a local ledger, and registers it with the lifecycle
// (localAssetStorageStack#77, POST /asks). A reviewer signed in with Solid-OIDC
// decides it there. The lifecycle answers with an `ask-decided` receipt over
// {askId, requestS256, decision, approver, decidedAt}, Ed25519-signed, which is
// verified here against the lifecycle's GET /keys and nothing else.
//
// The ledger is append-only JSON lines under Manager's state directory, each
// line HMAC-chained to the one before with a key kept beside it (0600). It holds
// security metadata only (ids, hook, preparer, digest, status), never the call's
// content, so it needs no POD. It is what makes pending asks survive a restart
// and an approval admit its retry once.
import { createHmac, createPublicKey, randomBytes, verify as edVerify } from 'crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import axios, { type AxiosInstance } from 'axios';
import { constantTimeHexEqual, jcs, sha256Jcs } from './crypto.js';

/** The digest that binds an ask, and its approval, to one call. */
export function askRequestS256(hook: string, request: unknown, caller: string): string {
  return sha256Jcs({ hook, request: request ?? null, caller });
}

// ── The ledger ────────────────────────────────────────────────────────────────

export interface AskLedgerEvent {
  type: 'ask.created' | 'ask.reviewed' | 'ask.resolved' | 'ask.consumed';
  askId: string;
  at: number;
  [k: string]: unknown;
}

interface LedgerLine {
  seq: number;
  prev: string;
  event: AskLedgerEvent | { type: 'checkpoint'; prevHead: string; droppedLines: number; live: AskLedgerEvent[] };
  mac: string;
}

const GENESIS = '0'.repeat(64);

/** Where the ledger lives: RE_ACS_ASK_LEDGER, else $RE_INSTANCE_STATE_DIR/manager/acs-asks.jsonl. */
export function askLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['RE_ACS_ASK_LEDGER']?.trim();
  if (explicit) return explicit;
  return join(env['RE_INSTANCE_STATE_DIR'] || join(homedir(), '.reality-engine'), 'manager', 'acs-asks.jsonl');
}

export class AskLedgerError extends Error {}

/**
 * Append-only, HMAC-chained. `load` verifies every line and refuses a broken
 * chain (the Guardian then refuses to start: its posture is refuse). At load
 * the file is compacted to the events of asks still live (pending, or approved
 * and not yet used), behind a checkpoint line naming the head it replaced.
 */
export class AskLedger {
  private readonly key: Buffer;
  private seq = 0;
  private head = GENESIS;

  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const keyFile = `${file}.key`;
    if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    chmodSync(keyFile, 0o600);
    this.key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
    if (this.key.length !== 32) throw new AskLedgerError(`${keyFile} is not a 32-byte hex key`);
  }

  private mac(seq: number, prev: string, event: LedgerLine['event']): string {
    return createHmac('sha256', this.key).update(jcs({ seq, prev, event })).digest('hex');
  }

  private line(event: LedgerLine['event']): string {
    const seq = this.seq + 1;
    const mac = this.mac(seq, this.head, event);
    const text = JSON.stringify({ seq, prev: this.head, event, mac } satisfies LedgerLine);
    this.seq = seq;
    this.head = mac;
    return text;
  }

  /** Reads and verifies the ledger; returns the live asks' events in order, compacting the file to them. */
  load(isLive: (events: AskLedgerEvent[]) => Set<string>): AskLedgerEvent[] {
    if (!existsSync(this.file)) return [];
    const text = readFileSync(this.file, 'utf8');
    const events: AskLedgerEvent[] = [];
    let prev = GENESIS;
    let n = 0;
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      n += 1;
      let l: LedgerLine;
      try { l = JSON.parse(raw) as LedgerLine; } catch { throw new AskLedgerError(`${this.file} line ${n}: not JSON`); }
      if (l.seq !== n || l.prev !== prev || !constantTimeHexEqual(l.mac, this.mac(l.seq, l.prev, l.event))) {
        throw new AskLedgerError(`${this.file} line ${n}: the chain does not verify (edited, reordered or truncated)`);
      }
      if (l.event.type === 'checkpoint') {
        if (n !== 1) throw new AskLedgerError(`${this.file} line ${n}: a checkpoint after the first line`);
        events.push(...l.event.live);
      } else {
        events.push(l.event);
      }
      prev = l.mac;
    }
    const live = isLive(events);
    const kept = events.filter((e) => live.has(e.askId));
    // Compact: a checkpoint carrying the live events, written beside and renamed in.
    this.seq = 0;
    this.head = GENESIS;
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, `${this.line({ type: 'checkpoint', prevHead: prev, droppedLines: n, live: kept })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    return kept;
  }

  append(event: AskLedgerEvent): void {
    appendFileSync(this.file, `${this.line(event)}\n`, { mode: 0o600 });
  }
}

// ── The lifecycle review ──────────────────────────────────────────────────────

export interface AskDecidedReceipt {
  id: string;
  type: string;
  askId: string;
  requestS256: string;
  decision: 'approve' | 'deny';
  approver: string;
  decidedAt: string;
  kid: string;
  signature: string;
  [k: string]: unknown;
}

interface Jwk { kid: string; kty: string; crv: string; x: string }

/** The lifecycle's own check (integrity.js verifyReceipt): Ed25519 over the RFC 8785 form without `signature`. */
export function verifyAskReceipt(receipt: unknown, jwks: { keys?: Jwk[] } | null): receipt is AskDecidedReceipt {
  if (!receipt || typeof receipt !== 'object') return false;
  const r = receipt as Record<string, unknown>;
  if (typeof r['signature'] !== 'string' || typeof r['kid'] !== 'string') return false;
  const key = (jwks?.keys ?? []).find((k) => k.kid === r['kid']);
  if (!key) return false;
  const { signature, ...unsigned } = r;
  try {
    const pub = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: 'jwk' });
    return edVerify(null, Buffer.from(jcs(unsigned)), pub, Buffer.from(signature as string, 'base64url'));
  } catch {
    return false;
  }
}

export interface AskReviewRegistration {
  askId: string;
  hook: string;
  preparer: string;
  requestS256: string;
  reason: string;
}

export interface AskReview {
  readonly where: string;
  register(ask: AskReviewRegistration): Promise<void>;
  /** The verified receipt once decided, null while pending; throws when the lifecycle cannot say. */
  decision(askId: string): Promise<AskDecidedReceipt | null>;
}

/**
 * The lifecycle as the review host: Manager's ACS Guardian holds the `guardian`
 * service token. Calls go over the default axios instance, which carries the
 * lane's mTLS agent (laneTls.installAxios in server.ts).
 */
export function lifecycleAskReview(baseUrl: string, guardianToken: string, client: AxiosInstance = axios): AskReview {
  const url = (p: string) => new URL(p, baseUrl).href;
  const auth = { headers: { authorization: `Bearer ${guardianToken}` }, validateStatus: () => true, timeout: 5000 };
  let jwks: { keys?: Jwk[] } | null = null;
  const keys = async (kid: string) => {
    if (!jwks || !(jwks.keys ?? []).some((k) => k.kid === kid)) {
      const r = await client.get(url('/keys'), { validateStatus: () => true, timeout: 5000 });
      if (r.status !== 200) throw new Error(`lifecycle GET /keys: ${r.status}`);
      jwks = r.data as { keys?: Jwk[] };
    }
    return jwks;
  };
  return {
    where: baseUrl,
    async register(ask) {
      const r = await client.post(url('/asks'), ask, auth);
      // 409: already registered (a retried registration after a restart).
      if (r.status !== 201 && r.status !== 409) throw new Error(`lifecycle POST /asks: ${r.status} ${JSON.stringify(r.data)}`);
    },
    async decision(askId) {
      const r = await client.get(url(`/asks/${encodeURIComponent(askId)}`), auth);
      if (r.status !== 200) throw new Error(`lifecycle GET /asks/${askId}: ${r.status}`);
      const ask = r.data as { status?: string; receipt?: unknown };
      if (ask.status === 'pending') return null;
      const receipt = ask.receipt as AskDecidedReceipt | undefined;
      if (!receipt || typeof receipt.kid !== 'string') throw new Error(`lifecycle ask ${askId} is ${ask.status} without a receipt`);
      if (!verifyAskReceipt(receipt, await keys(receipt.kid))) throw new Error(`lifecycle ask ${askId}: the receipt does not verify with /keys`);
      return receipt;
    },
  };
}

/** LIFECYCLE_URL with LIFECYCLE_GUARDIAN_TOKEN_FILE (or LIFECYCLE_GUARDIAN_TOKEN); null when either is missing. */
export function askReviewFromEnv(env: NodeJS.ProcessEnv = process.env): AskReview | null {
  const base = env['LIFECYCLE_URL']?.trim();
  const file = env['LIFECYCLE_GUARDIAN_TOKEN_FILE']?.trim();
  const token = file ? readFileSync(file, 'utf8').trim() : env['LIFECYCLE_GUARDIAN_TOKEN']?.trim();
  if (!base || !token) return null;
  return lifecycleAskReview(base, token);
}
