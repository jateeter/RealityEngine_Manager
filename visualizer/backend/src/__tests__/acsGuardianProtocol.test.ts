import { describe, expect, it } from 'vitest';
import express from 'express';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { serverOptions, profileGroups, PROFILE_SUITES } from '../laneTls.js';
import { PassThrough } from 'node:stream';
import { hkdfSync } from 'node:crypto';
import {
  deriveAcsSessionKey,
  hmacSha256Jcs,
  jcs,
  sha256Hex,
  verifyAcsEnvelope,
} from '../acs/crypto.js';
import {
  ACS_ERROR_CODES,
  ACS_VERSION,
  AcsGuardianEndpoint,
} from '../acs/endpoint.js';
import { mountAcsGuardian } from '../acs/http.js';
import { runAcsStdio } from '../acs/stdio.js';

describe('OWASP ACS v0.1.5 Guardian Protocol (#385-#388)', () => {
  const masterKey = Buffer.from('0123456789abcdef'.repeat(4), 'hex');

  it('performs ClientHello/ServerHello handshake, system/ping (unaudited), and fail-closed startup posture (#385)', async () => {
    let clockMs = 1_765_060_000_000;
    const ep = new AcsGuardianEndpoint({
      guardianId: 'acs-guard-1',
      masterKey,
      now: () => clockMs,
    });

    expect(ep.statusJson()).toMatchObject({
      ready: true,
      startup_posture: 'refuse',
      on_decision_failure: 'deny',
      acs_version: ACS_VERSION,
      error_codes: ACS_ERROR_CODES,
    });

    // Hook before handshake returns NOT_HANDSHAKEN (-32001) and is still signed
    const preHs = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'pre-1',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'r0',
        timestamp: clockMs,
        metadata: { session_id: 'sess-uninit', agent_id: 'agent-1' },
      },
    });
    expect((preHs['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.NOT_HANDSHAKEN);
    expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-uninit'), preHs)).toBe(true);

    // Valid handshake/hello
    const hello = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'hello-1',
      method: 'handshake/hello',
      params: {
        acs_version: ACS_VERSION,
        session_id: 'sess-1',
        agent_id: 'agent-1',
        timeout_config: { decision_timeout_ms: 2500, handshake_timeout_ms: 2000 },
      },
    });
    const sessionKey = deriveAcsSessionKey(masterKey, 'sess-1');
    expect(verifyAcsEnvelope(sessionKey, hello)).toBe(true);
    expect((hello['result'] as Record<string, unknown>)['server_hello']).toMatchObject({
      acs_version: ACS_VERSION,
      guardian_id: 'acs-guard-1',
      session_id: 'sess-1',
      startup_posture: 'refuse',
      timeout_config: {
        decision_timeout_ms: 2500,
        handshake_timeout_ms: 2000,
        on_decision_failure: 'deny',
      },
    });

    // system/ping succeeds and never appends to audit chain
    const ping = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'ping-1',
      method: 'system/ping',
      params: { session_id: 'sess-1' },
    });
    expect(verifyAcsEnvelope(sessionKey, ping)).toBe(true);
    expect((ping['result'] as Record<string, unknown>)['ok']).toBe(true);
    expect(ep.sessionAuditEntries('sess-1')).toHaveLength(0);

    // Startup refusal refuses RPC calls with STARTUP_REFUSED (-32004)
    ep.setReady(false, 'missing policy file');
    const refused = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'refuse-1',
      method: 'system/ping',
      params: { session_id: 'sess-1' },
    });
    expect((refused['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.STARTUP_REFUSED);
    expect(verifyAcsEnvelope(sessionKey, refused)).toBe(true);

    // Evaluator exception fails closed with deny (on_decision_failure: deny)
    clockMs += 100;
    ep.setReady(true);
    ep.setEvaluator(() => {
      throw new Error('evaluator crashed');
    });
    const failClosed = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'fc-1',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-fc-1',
        nonce: 'n-fc-1',
        timestamp: clockMs,
        metadata: { session_id: 'sess-1', agent_id: 'agent-1' },
      },
    });
    expect(failClosed['result']).toMatchObject({
      disposition: 'deny',
      reason_code: 'evaluation_failed',
    });
    expect(verifyAcsEnvelope(sessionKey, failClosed)).toBe(true);
  });

  it('fails closed (deny) by default when no evaluator or orchestrator is configured', async () => {
    const nowMs = 1_765_060_050_000;
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => nowMs });
    await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'h-fc',
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-fc', agent_id: 'agent-fc' },
    });
    const sk = deriveAcsSessionKey(masterKey, 'sess-fc');
    const denied = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'rm-1',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-rm-rf',
        timestamp: nowMs,
        metadata: { session_id: 'sess-fc', agent_id: 'agent-fc' },
        payload: { toolName: 'shell', command: 'rm -rf /' },
      },
    });
    expect(verifyAcsEnvelope(sk, denied)).toBe(true);
    expect(denied['result']).toMatchObject({
      disposition: 'deny',
      reason_code: 'no_evaluator_configured',
    });
  });

  it('rejects duplicate request_id, duplicate nonce, and out-of-window timestamps (#386)', async () => {
    const nowMs = 1_765_060_100_000;
    const ep = new AcsGuardianEndpoint({
      masterKey,
      skewWindowMs: 5_000,
      now: () => nowMs,
      evaluator: () => ({ disposition: 'allow', reason: 'test-allow', reason_code: 'allow' }),
    });
    await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'h',
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-r', agent_id: 'agent-r' },
    });
    const sk = deriveAcsSessionKey(masterKey, 'sess-r');

    const ok = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'r1',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-1',
        nonce: 'nonce-1',
        timestamp: nowMs,
        metadata: { session_id: 'sess-r', agent_id: 'agent-r' },
      },
    });
    expect((ok['result'] as Record<string, unknown>)['disposition']).toBe('allow');

    // Duplicate request_id -> REPLAY_DETECTED
    const dupReq = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'r2',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-1',
        nonce: 'nonce-2',
        timestamp: nowMs,
        metadata: { session_id: 'sess-r', agent_id: 'agent-r' },
      },
    });
    expect((dupReq['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.REPLAY_DETECTED);
    expect(verifyAcsEnvelope(sk, dupReq)).toBe(true);

    // Duplicate nonce -> REPLAY_DETECTED
    const dupNonce = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'r3',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-2',
        nonce: 'nonce-1',
        timestamp: nowMs,
        metadata: { session_id: 'sess-r', agent_id: 'agent-r' },
      },
    });
    expect((dupNonce['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.REPLAY_DETECTED);

    // Timestamp outside 5000ms skew window -> TIMESTAMP_OUT_OF_WINDOW
    const stale = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'r4',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-3',
        nonce: 'nonce-3',
        timestamp: new Date(nowMs - 10_000).toISOString(),
        metadata: { session_id: 'sess-r', agent_id: 'agent-r' },
      },
    });
    expect((stale['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW);
    expect(verifyAcsEnvelope(sk, stale)).toBe(true);
  });

  it('derives HKDF-SHA256 session keys per §10 and signs/verifies JCS envelopes including errors (#387)', async () => {
    const derived = deriveAcsSessionKey(masterKey, 'sess-crypto');
    const direct = Buffer.from(
      hkdfSync('sha256', masterKey, Buffer.alloc(32, 0), Buffer.from('sess-crypto', 'utf8'), 32),
    );
    expect(derived.equals(direct)).toBe(true);

    const ep = new AcsGuardianEndpoint({ masterKey });
    const bad = await ep.handleRpc({ jsonrpc: '2.0', id: 'bad-m', method: 'unknown/method', params: { session_id: 'sess-crypto' } });
    expect(verifyAcsEnvelope(derived, bad)).toBe(true);
    const { signature: _ignored, ...unsigned } = bad;
    expect(bad['signature']).toBe(hmacSha256Jcs(derived, unsigned));
    expect(jcs({ b: -0, a: 1 })).toBe('{"a":1,"b":0}');
    expect(sha256Hex('abc')).toHaveLength(64);
  });

  it('enforces ASK distinct approver (GOV07), DEFER exposure budget, and MODIFY -> DENY modify_unsupported (#388)', async () => {
    const nowMs = 1_765_060_200_000;
    const ep = new AcsGuardianEndpoint({
      masterKey,
      sessionExposureBudgetMs: 1_500,
      now: () => nowMs,
    });
    await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'h',
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-d', agent_id: 'prep-agent' },
    });

    // MODIFY -> DENY with modify_unsupported + audit event
    const modRes = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'd-mod',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-mod',
        timestamp: nowMs,
        metadata: { session_id: 'sess-d', agent_id: 'prep-agent' },
        payload: { requestedDisposition: 'modify' },
      },
    });
    expect(modRes['result']).toMatchObject({
      disposition: 'deny',
      reason_code: 'modify_unsupported',
    });

    // DEFER consumes exposure budget and enforces timeout_decision: deny
    const def1 = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'd-def1',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-def1',
        timestamp: nowMs,
        metadata: { session_id: 'sess-d', agent_id: 'prep-agent' },
        payload: { requestedDisposition: 'defer', deferMs: 1_000 },
      },
    });
    expect(def1['result']).toMatchObject({
      disposition: 'defer',
      resolution_timeout_ms: 1_000,
      timeout_decision: 'deny',
      remaining_exposure_budget_ms: 500,
    });

    const def2 = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'd-def2',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-def2',
        timestamp: nowMs,
        metadata: { session_id: 'sess-d', agent_id: 'prep-agent' },
        payload: { requestedDisposition: 'defer', deferMs: 1_000 },
      },
    });
    expect(def2['result']).toMatchObject({
      disposition: 'defer',
      resolution_timeout_ms: 500,
      timeout_decision: 'deny',
      remaining_exposure_budget_ms: 0,
    });

    // Exhausted exposure budget fails closed to deny
    const def3 = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'd-def3',
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-def3',
        timestamp: nowMs,
        metadata: { session_id: 'sess-d', agent_id: 'prep-agent' },
        payload: { requestedDisposition: 'defer', deferMs: 100 },
      },
    });
    expect(def3['result']).toMatchObject({
      disposition: 'deny',
      reason_code: 'exposure_budget_exhausted',
    });

    // ASK parks and rejects self-approval (403), accepts distinct approver (200), rejects replay (409)
    const askRes = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 'd-ask',
      method: 'steps/agentTrigger',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'req-ask',
        timestamp: nowMs,
        metadata: { session_id: 'sess-d', agent_id: 'prep-agent' },
        payload: { requiresApproval: true, preparer: 'prep-1' },
      },
    });
    const askId = String((askRes['result'] as Record<string, unknown>)['ask_id']);
    expect(ep.resolveAsk(askId, { decision: 'approve', approver: 'prep-1' }).status).toBe(403);
    expect(ep.resolveAsk(askId, { decision: 'approve', approver: 'reviewer-2' }).status).toBe(200);
    expect(ep.resolveAsk(askId, { decision: 'deny', approver: 'reviewer-2' }).status).toBe(409);

    // All 5 audit entries (mod + 3 defers + ask) form an intact chain
    const chain = ep.getSession('sess-d')?.auditChain;
    expect(chain?.entries()).toHaveLength(5);
    expect(chain?.verify(deriveAcsSessionKey(masterKey, 'sess-d'))).toEqual([]);
  });

  it('serves JSON-RPC over profile TLS and stdio transports (#385)', async () => {
    const nowMs = 1_765_060_300_000;
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => nowMs });

    // stdio line-delimited transport
    const input = new PassThrough();
    const output = new PassThrough();
    const outLines: string[] = [];
    output.on('data', (chunk: Buffer) => outLines.push(chunk.toString('utf8')));
    const stdioDone = runAcsStdio(ep, input, output);
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 's-1',
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-io', agent_id: 'agent-io' },
    })}\n`);
    input.write('not-valid-json\n');
    input.end();
    await stdioDone;
    const joined = outLines.join('').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(joined).toHaveLength(2);
    expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-io'), joined[0])).toBe(true);
    expect((joined[1]['error'] as Record<string, unknown>)['code']).toBe(ACS_ERROR_CODES.PARSE_ERROR);

    // Express mount over the canonical TLS profile, with a task-owned test CA.
    const app = express();
    app.use(express.json());
    mountAcsGuardian(app, { endpoint: ep });
    const dir = mkdtempSync(join(tmpdir(), 're-acs-tls-'));
    const file = (name: string) => join(dir, name);
    const openssl = ['/opt/homebrew/opt/openssl@3.5/bin/openssl', '/opt/homebrew/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl';
    const run = (...args: string[]) => execFileSync(openssl, args, { cwd: dir, stdio: 'pipe' });
    let server: ReturnType<typeof createServer> | undefined;
    try {
      run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes', '-sha384', '-days', '1', '-subj', '/CN=acs-fixture-ca', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca.key', '-out', 'ca.crt');
      run('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes', '-subj', '/CN=acs-fixture', '-keyout', 'leaf.key', '-out', 'leaf.csr');
      writeFileSync(file('leaf.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature\n');
      run('x509', '-req', '-sha384', '-days', '1', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', 'leaf.ext', '-out', 'leaf.crt');
      const settings = { cert: file('leaf.crt'), key: file('leaf.key'), ca: file('ca.crt') };
      const listener = createServer(serverOptions(settings, 'required'), app);
      server = listener;
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
      const addr = listener.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const body = JSON.stringify({ jsonrpc: '2.0', id: 'http-p', method: 'system/ping', params: { session_id: 'sess-io' } });
      const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(`https://127.0.0.1:${port}/api/acs`, {
          method: 'POST', ca: readFileSync(settings.ca), cert: readFileSync(settings.cert), key: readFileSync(settings.key),
          minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: PROFILE_SUITES, ecdhCurve: profileGroups(),
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (response) => {
          expect((response.socket as TLSSocket).getProtocol()).toBe('TLSv1.3');
          expect(PROFILE_SUITES.split(':')).toContain((response.socket as TLSSocket).getCipher().name);
          let raw = ''; response.setEncoding('utf8');
          response.on('data', (chunk: string) => { raw += chunk; });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: raw }));
        });
        req.on('error', reject); req.setTimeout(4000, () => req.destroy(new Error('ACS fixture request timed out'))); req.end(body);
      });
      expect(reply.status).toBe(200);
      const pingJson = JSON.parse(reply.body) as Record<string, unknown>;
      expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-io'), pingJson)).toBe(true);
    } finally {
      if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
