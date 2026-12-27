// ACS asks under review (RealityEngine_CI#1187): an ask binds to its call by
// requestS256, persists in the ledger, is registered with the lifecycle
// (localAssetStorageStack#77), and its retry is admitted exactly once with a
// verified `ask-decided` receipt for that very call. The lifecycle here is a
// stand-in on a local http server that signs receipts as the real one does
// (Ed25519 over the RFC 8785 form, served keys at /keys).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as edSign, randomUUID } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as https from 'https';
import { execFileSync } from 'child_process';
import axios from 'axios';
import type { AddressInfo } from 'net';
import express from 'express';
import { AcsGuardianEndpoint, ACS_VERSION } from '../acs/endpoint.js';
import { AskLedger, askRequestS256, lifecycleAskReview, type AskReview } from '../acs/ask-review.js';
import { jcs } from '../acs/crypto.js';

const masterKey = Buffer.alloc(32, 9);
const now = 1_765_070_600_000;
const HOOK = 'protocols/MCP/tools/call';
const AGENT = 'agent:mcp-harness';
const GUARDIAN_TOKEN = 'grd-token-0123456789-0123456789-01';
const REVIEWER = 'https://assets-css.localhost:13443/reviewer/profile/card#me';
const dir = mkdtempSync(join(tmpdir(), 're-mgr-askreview-'));

// ── the lifecycle stand-in ───────────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kid = 'test-kid';
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' }] };
interface LcAsk { askId: string; hook: string; preparer: string; requestS256: string; status: string; receipt?: Record<string, unknown> }
const lcAsks = new Map<string, LcAsk>();
let lcRegistrations: Record<string, unknown>[] = [];
let lcDown = false;
function decide(askId: string, decision: 'approve' | 'deny', approver = REVIEWER, tamper?: (r: Record<string, unknown>) => void): void {
  const a = lcAsks.get(askId)!;
  const unsigned = { id: `rcpt-${randomUUID()}`, type: 'ask-decided', issuedAt: new Date(now).toISOString(), askId,
    requestS256: a.requestS256, decision, approver, decidedAt: new Date(now).toISOString(), kid };
  const receipt: Record<string, unknown> = { ...unsigned, signature: edSign(null, Buffer.from(jcs(unsigned)), privateKey).toString('base64url') };
  tamper?.(receipt);
  a.status = decision === 'approve' ? 'approved' : 'denied';
  a.receipt = receipt;
}
let lc: https.Server;
let lcUrl = '';

let endpoint: AcsGuardianEndpoint;
let review: AskReview;
let ledgerFile = '';
let seq = 0;
let session = '';

function newEndpoint(withReview = true): AcsGuardianEndpoint {
  return new AcsGuardianEndpoint({
    masterKey, now: () => now,
    evaluator: () => ({ disposition: 'ask', reason: 'mutating MCP tool', preparer: AGENT }),
    askLedger: new AskLedger(ledgerFile),
    askReview: withReview ? review : null,
  });
}
async function hello(ep: AcsGuardianEndpoint, s: string): Promise<void> {
  await ep.handleRpc({ jsonrpc: '2.0', id: 'hello', method: 'handshake/hello', params: { acs_version: ACS_VERSION, session_id: s, agent_id: AGENT } });
}
async function call(ep: AcsGuardianEndpoint, payload: Record<string, unknown>, opts: { askId?: string; session?: string } = {}) {
  const reply = await ep.handleRpc({
    jsonrpc: '2.0', id: `c-${++seq}`, method: HOOK,
    params: {
      acs_version: ACS_VERSION, request_id: `r-${seq}-${randomUUID()}`, timestamp: now,
      metadata: { session_id: opts.session ?? session, agent_id: AGENT }, payload,
      ...(opts.askId ? { ask_id: opts.askId } : {}),
    },
  });
  return reply['result'] as { disposition: string; reason_code: string; ask_id?: string };
}
const write = (n = 1) => ({ name: 're.frame_write_document', arguments: { assetId: 'a-1', text: `v${n}` } });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  const guardian = (req: express.Request) => req.headers.authorization === `Bearer ${GUARDIAN_TOKEN}`;
  app.get('/keys', (_req, res) => { res.json(jwks); });
  app.post('/asks', (req, res) => {
    if (lcDown) { res.status(503).json({ error: 'down' }); return; }
    if (!guardian(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
    lcRegistrations.push(req.body);
    if (lcAsks.has(req.body.askId)) { res.status(409).json({ error: 'ask already registered' }); return; }
    lcAsks.set(req.body.askId, { ...req.body, status: 'pending' });
    res.status(201).json(lcAsks.get(req.body.askId));
  });
  app.get('/asks/:id', (req, res) => {
    if (lcDown) { res.status(503).json({ error: 'down' }); return; }
    if (!guardian(req)) { res.status(401).json({ error: 'unauthorized' }); return; }
    const a = lcAsks.get(req.params.id);
    if (!a) { res.status(404).json({ error: 'ask not found' }); return; }
    res.json(a);
  });
  // TLS, as the lifecycle serves it; the client trusts the test certificate.
  const key = join(dir, 'lc.key');
  const cert = join(dir, 'lc.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes', '-sha384', '-days', '1',
    '-subj', '/CN=lifecycle', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  lc = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, app);
  lc.listen(0, '127.0.0.1');
  await new Promise((r) => lc.once('listening', r));
  lcUrl = `https://127.0.0.1:${(lc.address() as AddressInfo).port}/`;
  const client = axios.create({ httpsAgent: new https.Agent({ ca: readFileSync(cert) }) });
  review = lifecycleAskReview(lcUrl, GUARDIAN_TOKEN, client);
});
afterAll(() => {
  lc.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  ledgerFile = join(dir, `asks-${randomUUID()}.jsonl`);
  lcRegistrations = [];
  lcDown = false;
  session = `s-${randomUUID()}`;
  endpoint = newEndpoint();
  await hello(endpoint, session);
});

describe('an ask under the lifecycle review (RealityEngine_CI#1187)', () => {
  it('registers with the lifecycle bound to the call by requestS256, never sending its content', async () => {
    const r = await call(endpoint, write());
    expect(r.disposition).toBe('ask');
    expect(r.ask_id).toMatch(/^acs-ask-[0-9a-f-]{36}$/);
    expect(lcRegistrations).toHaveLength(1);
    const reg = lcRegistrations[0];
    expect(reg).toEqual({ askId: r.ask_id, hook: HOOK, preparer: AGENT, requestS256: askRequestS256(HOOK, write(), AGENT), reason: 'mutating MCP tool' });
    expect(JSON.stringify(reg)).not.toContain('v1');
    expect(endpoint.listAsks('pending').asks[0]).toMatchObject({ askId: r.ask_id, review: 'lifecycle', registered: true });
  });

  it('admits the retry exactly once after a reviewer approves, and not before', async () => {
    const askId = (await call(endpoint, write())).ask_id!;
    expect(await call(endpoint, write(), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_pending' });
    decide(askId, 'approve');
    expect(await call(endpoint, write(), { askId })).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved', ask_id: askId });
    expect(await call(endpoint, write(), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_already_used' });
    expect(endpoint.listAsks().asks.find((a) => a.askId === askId)).toMatchObject({ status: 'approved', approver: REVIEWER });
    expect(endpoint.listAsks().asks.find((a) => a.askId === askId)?.consumedAt).toBe(now);
  });

  it('refuses a retry with other arguments, from another session, or naming an unknown ask', async () => {
    const askId = (await call(endpoint, write(1))).ask_id!;
    decide(askId, 'approve');
    expect(await call(endpoint, write(2), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_request_mismatch' });
    const other = `s-${randomUUID()}`;
    await hello(endpoint, other);
    expect(await call(endpoint, write(1), { askId, session: other })).toMatchObject({ disposition: 'deny', reason_code: 'ask_scope_mismatch' });
    expect(await call(endpoint, write(1), { askId: 'acs-ask-unknown' })).toMatchObject({ disposition: 'deny', reason_code: 'ask_unknown' });
    // None of those used the approval.
    expect(await call(endpoint, write(1), { askId })).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved' });
  });

  it('refuses a denied ask, a receipt that does not verify, and a receipt for another request', async () => {
    const denied = (await call(endpoint, write(1))).ask_id!;
    decide(denied, 'deny');
    expect(await call(endpoint, write(1), { askId: denied })).toMatchObject({ disposition: 'deny', reason_code: 'ask_denied' });

    const forged = (await call(endpoint, write(2))).ask_id!;
    decide(forged, 'deny', REVIEWER, (r) => { r['decision'] = 'approve'; });
    expect(await call(endpoint, write(2), { askId: forged })).toMatchObject({ disposition: 'deny', reason_code: 'ask_review_unavailable' });

    const swapped = (await call(endpoint, write(3))).ask_id!;
    lcAsks.get(swapped)!.requestS256 = askRequestS256(HOOK, write(4), AGENT);
    decide(swapped, 'approve');
    expect(await call(endpoint, write(3), { askId: swapped })).toMatchObject({ disposition: 'deny', reason_code: 'ask_receipt_mismatch' });
    expect(endpoint.listAsks().asks.every((a) => a.consumedAt === undefined)).toBe(true);
  });

  it('fails closed when the lifecycle cannot answer, and registers what it missed later', async () => {
    lcDown = true;
    const askId = (await call(endpoint, write())).ask_id!;
    expect(lcAsks.has(askId)).toBe(false);
    expect(await call(endpoint, write(), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_review_unavailable' });
    lcDown = false;
    expect(await endpoint.registerPendingAsks()).toEqual({ registered: 1, failed: [] });
    expect(lcAsks.get(askId)?.status).toBe('pending');
  });

  it('Manager\'s own route decides nothing while the lifecycle hosts the review', async () => {
    const askId = (await call(endpoint, write())).ask_id!;
    expect(endpoint.resolveAsk(askId, { decision: 'approve', approver: 'alice' }).status).toBe(409);
  });
});

describe('asks persist across a restart (RealityEngine_CI#1187)', () => {
  it('a pending ask survives, and its approval after the restart admits the retry once', async () => {
    const askId = (await call(endpoint, write())).ask_id!;
    const restarted = newEndpoint();
    await hello(restarted, session);
    expect(restarted.listAsks('pending').asks.map((a) => a.askId)).toEqual([askId]);
    decide(askId, 'approve');
    expect(await call(restarted, write(), { askId })).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved' });
    const again = newEndpoint();
    await hello(again, session);
    expect(await call(again, write(), { askId })).toMatchObject({ disposition: 'deny' });
    expect(again.listAsks().asks.map((a) => a.askId)).not.toContain(askId);
  });

  it('a ledger that was edited refuses the Guardian\'s start', async () => {
    await call(endpoint, write());
    const lines = readFileSync(ledgerFile, 'utf8').trim().split('\n');
    const i = lines.findIndex((l) => JSON.parse(l).event.type === 'ask.created');
    const created = JSON.parse(lines[i]);
    created.event.ask.preparer = 'someone-else';
    lines[i] = JSON.stringify(created);
    writeFileSync(ledgerFile, `${lines.join('\n')}\n`);
    const refused = newEndpoint();
    expect(refused.isReady()).toBe(false);
    expect(refused.statusJson()['startup_error']).toMatch(/ledger refused.*does not verify/);
  });

  it('the ledger holds no call content, and its key is private', async () => {
    await call(endpoint, write(7));
    expect(readFileSync(ledgerFile, 'utf8')).not.toContain('v7');
    const { statSync } = await import('fs');
    expect(statSync(`${ledgerFile}.key`).mode & 0o777).toBe(0o600);
  });
});

describe('without a lifecycle review, Manager\'s own approval (#473) admits the retry once', () => {
  it('approve through the local route, then one admitted retry', async () => {
    const local = newEndpoint(false);
    await hello(local, session);
    const askId = (await call(local, write())).ask_id!;
    expect(lcRegistrations).toHaveLength(0);
    expect(await call(local, write(), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_pending' });
    expect(local.resolveAsk(askId, { decision: 'approve', approver: 'alice' }).status).toBe(200);
    expect(await call(local, write(), { askId })).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved' });
    expect(await call(local, write(), { askId })).toMatchObject({ disposition: 'deny', reason_code: 'ask_already_used' });
  });
});

describe('acsAskOptionsFromEnv (RealityEngine_CI#1187)', () => {
  it('a ledger under the state directory, the lifecycle review only with its URL and guardian token', async () => {
    const { acsAskOptionsFromEnv } = await import('../acs/http.js');
    const state = join(dir, `state-${randomUUID()}`);
    const local = acsAskOptionsFromEnv({ RE_INSTANCE_STATE_DIR: state });
    expect('options' in local && local.options.askLedger?.file).toBe(join(state, 'manager', 'acs-asks.jsonl'));
    expect('options' in local && local.options.askReview).toBeNull();
    const tokenFile = join(dir, `guardian-${randomUUID()}`);
    writeFileSync(tokenFile, `${GUARDIAN_TOKEN}\n`, { mode: 0o600 });
    const reviewed = acsAskOptionsFromEnv({ RE_INSTANCE_STATE_DIR: state, LIFECYCLE_URL: lcUrl, LIFECYCLE_GUARDIAN_TOKEN_FILE: tokenFile });
    expect('options' in reviewed && reviewed.options.askReview?.where).toBe(lcUrl);
  });

  it('a state directory that cannot be written keeps asks in memory and warns, rather than refusing the Guardian', async () => {
    const { acsAskOptionsFromEnv } = await import('../acs/http.js');
    const blocker = join(dir, `file-${randomUUID()}`);
    writeFileSync(blocker, 'not a directory');
    const r = acsAskOptionsFromEnv({ RE_ACS_ASK_LEDGER: join(blocker, 'acs-asks.jsonl') });
    expect('options' in r && r.options.askLedger).toBeNull();
    expect('warning' in r && r.warning).toMatch(/kept in memory/);
  });
});
