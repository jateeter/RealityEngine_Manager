/**
 * A2A Framework v0.1 (`re-a2a-v0.1`) contract tests for the TypeScript PE.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { Ledger } from '../dispatch/Ledger.js';
import type { DispatchRecord } from '../dispatch/types.js';
import type { TriggerEnvelope } from '../triggers/types.js';
import {
  A2AService,
  buildAuditChain,
  createReplayCache,
  deriveSessionKey,
  evaluatePolicy,
  jcs,
  policyDigest,
  RE_EXTENSION_URI,
  sha256Jcs,
  sha256Raw,
  signInstanceVerdict,
  validatePolicy,
  verifyAuditChain,
  verifyInstanceVerdict,
} from '../integrations/a2aFramework.js';

describe('A2AFramework JCS, HKDF/HMAC audit chain, and CI#929 verdict signing', () => {
  it('matches frozen V-C1/V-C2 and V-A1..V-A4 fixtures', () => {
    const jcsInput = {
      z: 1.0,
      a: 'café',
      b: -0.0,
      nested: { k2: [true, false, null], k1: 42 },
    };
    expect(jcs(jcsInput)).toBe(
      '{"a":"café","b":0,"nested":{"k1":42,"k2":[true,false,null]},"z":1}',
    );
    expect(sha256Jcs(jcsInput)).toBe(
      '3e6913e93d2d99c64a89dac3380ae67e749407faeabdb3d2baedde717fc19b4c',
    );

    const masterKey = sha256Raw('re-a2a-v0.1-fixture-master');
    const instanceKey = sha256Raw('re-a2a-v0.1-fixture-instance');
    const sessionKey = deriveSessionKey(masterKey, 'disp-42');
    const steps = [
      {
        hook: 'steps/sessionStart',
        disposition: 'allow',
        reason: 'session-open',
        policyDigest: 'cb61a963c6ded526ee784279f6f574760425049326c8a5331d8e4cada93861f3',
        klineRef: 'kline-ifrs-99',
        clock: { instance: 'inst-cpp-1-0001', lamport: 100, step: 1 },
        requestPayload: { sessionId: 'disp-42', step: 1 },
        entry: { event: 'sessionStart' },
      },
      {
        hook: 'steps/sessionEnd',
        disposition: 'allow',
        reason: 'session-seal',
        policyDigest: 'cb61a963c6ded526ee784279f6f574760425049326c8a5331d8e4cada93861f3',
        klineRef: 'kline-ifrs-99',
        clock: { instance: 'inst-cpp-1-0001', lamport: 105, step: 2 },
        requestPayload: { sessionId: 'disp-42', step: 2 },
        entry: { event: 'sessionEnd' },
      },
    ];

    const chain = buildAuditChain(steps, sessionKey);
    expect(chain).toHaveLength(2);
    expect(chain[0].chainHash).toBe(
      'a1b1d844757e959b534cb1efd97c1dd4544ad551bf91b17b31ca1608cc65513c',
    );
    expect(chain[0].signature).toBe(
      'ad12c69b15e410c3ad51921c61d91c9994fddd5c3884a68bdcc0170dddfc74b4',
    );
    expect(chain[1].chainHash).toBe(
      'b49bf9e3393a17b62849d78198f62d1aa1cb7c4e43fbdc6b7d6f48ab1a696c17',
    );
    expect(chain[1].signature).toBe(
      'ed40a9cfe63762a0181afd5e497d19cafaab542be4827383f806d7c2299247d4',
    );
    expect(verifyAuditChain(chain, sessionKey)).toEqual([]);

    const tampered = chain.map((c, idx) => (idx === 0 ? { ...c, signature: 'f'.repeat(64) } : c));
    expect(verifyAuditChain(tampered, sessionKey).length).toBeGreaterThan(0);

    const vote = {
      voteId: 'vote-77',
      instanceUuid: 'inst-cpp-1-0001',
      corpusDigest: 'c'.repeat(64),
      contextDigest: 'd'.repeat(64),
      verdict: 'allow',
      chainHash: chain[1].chainHash,
    };
    const sig = signInstanceVerdict(instanceKey, vote);
    expect(sig).toBe('2c6818d8dd9bb442fdcc2b9dd1a93ffece8209e4bdf8b89c6e6dd1476d531479');
    expect(verifyInstanceVerdict(instanceKey, vote, sig)).toBe(true);
    expect(verifyInstanceVerdict(instanceKey, vote, '0'.repeat(64))).toBe(false);
  });
});

describe('A2AFramework K7 policy evaluator', () => {
  it('matches frozen V-G2 and negative V-G1/V-G3/V-G4/V-G5 fixtures', () => {
    const clock = { instance: 'inst-cpp-1-0001', lamport: 200, step: 3 };
    const pol = {
      policyVersion: 're-a2a-policy-v0.1',
      default: { disposition: 'deny', reason: 'no-rule' },
      rules: [
        {
          id: 'allow-reply-from-langstack',
          hook: 'steps/userMessage',
          when: {
            all: [
              { field: 'caller.service', op: 'eq', value: 'localLangChainStack' },
              { field: 'extension.dispatch.skill', op: 'in', value: ['re.reply'] },
            ],
          },
          then: { disposition: 'allow', reason: 'langstack-reply' },
        },
        {
          id: 'ask-high-risk-trigger',
          hook: 'steps/agentTrigger',
          when: { field: 'target.tier', op: 'eq', value: 'privileged' },
          then: { disposition: 'ask', reason: 'requires-distinct-approver' },
        },
        {
          id: 'allow-commit',
          hook: 'steps/memoryStore',
          when: { field: 'caller.service', op: 'eq', value: 'localLangChainStack' },
          then: { disposition: 'allow', reason: 'commit-ok' },
        },
      ],
    };

    expect(validatePolicy(pol)).toEqual([]);
    expect(policyDigest(pol)).toBe(
      'cb61a963c6ded526ee784279f6f574760425049326c8a5331d8e4cada93861f3',
    );

    expect(
      evaluatePolicy(
        pol,
        'steps/userMessage',
        {
          request: { requestId: 'req-1', sessionId: 'disp-42' },
          caller: { service: 'localLangChainStack' },
          extension: { dispatch: { skill: 're.reply' } },
        },
        { clock },
      ).decision,
    ).toMatchObject({ disposition: 'allow', reason: 'langstack-reply' });

    expect(
      evaluatePolicy(
        pol,
        'steps/agentTrigger',
        { request: { requestId: 'req-2', sessionId: 'disp-42' }, target: { tier: 'privileged' } },
        { clock },
      ).decision,
    ).toMatchObject({ disposition: 'ask', reason: 'requires-distinct-approver' });

    expect(
      evaluatePolicy(
        pol,
        'steps/userMessage',
        { request: { requestId: 'req-3', sessionId: 'disp-42' }, caller: { service: 'other' } },
        { clock },
      ).decision,
    ).toMatchObject({ disposition: 'deny', reason: 'no-rule' });

    const commitRes = evaluatePolicy(
      pol,
      'steps/memoryStore',
      {
        request: { requestId: 'req-4', sessionId: 'disp-42' },
        caller: { service: 'localLangChainStack' },
        values: { risk: 0.75 },
      },
      { clock },
    );
    expect(commitRes.decision['disposition']).toBe('allow');
    expect((commitRes.effectivePayload['values'] as Record<string, unknown>)['risk']).toBe(0.75);

    expect(evaluatePolicy(null, 'steps/userMessage', {}).decision['reason']).toBe(
      'missing_policy_fail_closed',
    );

    const badMod = {
      policyVersion: 're-a2a-policy-v0.1',
      default: { disposition: 'deny', reason: 'no-rule' },
      rules: [
        {
          id: 'bad-modify-commit',
          hook: 'steps/memoryStore',
          when: { field: 'caller.service', op: 'eq', value: 'localLangChainStack' },
          then: { disposition: 'modify', redact: ['prompt.text'] },
        },
        {
          id: 'bad-modify-immutable',
          hook: 'steps/userMessage',
          when: { field: 'caller.service', op: 'eq', value: 'localLangChainStack' },
          then: { disposition: 'modify', redact: ['values.risk'] },
        },
      ],
    };
    expect(validatePolicy(badMod).length).toBeGreaterThan(0);
    expect(
      evaluatePolicy(badMod, 'steps/memoryStore', {
        request: { requestId: 'm1', sessionId: 's2' },
        caller: { service: 'localLangChainStack' },
      }).decision['reason'],
    ).toBe('modify_unsupported');
    expect(
      evaluatePolicy(badMod, 'steps/userMessage', {
        request: { requestId: 'm2', sessionId: 's2' },
        caller: { service: 'localLangChainStack' },
      }).decision['reason'],
    ).toBe('modify_immutable_field_refused');

    expect(
      validatePolicy({
        policyVersion: 're-a2a-policy-v0.1',
        default: { disposition: 'deny' },
        rules: [
          {
            id: 'bad',
            hook: 'steps/agentTrigger',
            when: { field: 'slaSeconds', op: 'eq', value: 60 },
            then: { disposition: 'allow' },
          },
        ],
      }).length,
    ).toBeGreaterThan(0);

    const rc = createReplayCache();
    const rPol = {
      policyVersion: 're-a2a-policy-v0.1',
      default: { disposition: 'deny', reason: 'no-rule' },
      rules: [
        {
          id: 'ok',
          hook: 'steps/userMessage',
          when: { field: 'caller.service', op: 'eq', value: 'localLangChainStack' },
          then: { disposition: 'allow', reason: 'ok' },
        },
      ],
    };
    const p1 = {
      request: { requestId: 'r1', sessionId: 'sr', nonce: 'n1', timestampMs: 1765056000000 },
      caller: { service: 'localLangChainStack' },
    };
    const pSkew = {
      request: { requestId: 'r2', sessionId: 'sr', nonce: 'n2', timestampMs: 1765055000000 },
      caller: { service: 'localLangChainStack' },
    };
    expect(
      evaluatePolicy(rPol, 'steps/userMessage', p1, { replayCache: rc, nowMs: 1765056000000 })
        .decision['disposition'],
    ).toBe('allow');
    expect(
      evaluatePolicy(rPol, 'steps/userMessage', p1, { replayCache: rc, nowMs: 1765056000000 })
        .decision['reason'],
    ).toBe('replay_detected');
    expect(
      evaluatePolicy(rPol, 'steps/userMessage', pSkew, { replayCache: rc, nowMs: 1765056000000 })
        .decision['reason'],
    ).toBe('clock_skew');
  });
});

describe('A2AService K2 surface & parked/unparked ledger transitions', () => {
  it('enforces token leak rejection, distinct approver 403 guard, and parked/unparked status updates', () => {
    const svc = new A2AService('inst-pe-ts-test', 3004, {});
    expect(svc.agentCard()['version']).toBe('1.0.1');
    expect(svc.statusJson()['reA2aVersion']).toBe('re-a2a-v0.1');

    const hdrs = { 'a2a-version': '1.0', 'a2a-extensions': RE_EXTENSION_URI };
    const [leakSt] = svc.handleRpc(hdrs, {
      jsonrpc: '2.0',
      id: 'rpc-leak',
      method: 'message/send',
      params: {
        message: {
          messageId: 'm-leak',
          contextId: 's-leak',
          metadata: { [RE_EXTENSION_URI]: { bearerToken: 'secret' } },
        },
      },
    });
    expect(leakSt).toBe(400);

    const events: Array<[string, string]> = [];
    const cb = (dId: string, st: string) => {
      events.push([dId, st]);
    };

    const [askSt, askBody] = svc.handleRpc(
      hdrs,
      {
        jsonrpc: '2.0',
        id: 'rpc-ask',
        method: 'message/send',
        params: {
          message: {
            messageId: 'm-ask',
            contextId: 's-ask',
            metadata: {
              [RE_EXTENSION_URI]: {
                dispatch: { dispatchId: 'd-ask', preparer: 'prep-1', requiresApproval: true },
              },
            },
          },
        },
      },
      cb,
    );
    expect(askSt).toBe(200);
    const result = askBody['result'] as Record<string, unknown>;
    const askId = String(result['askId'] ?? '');
    expect(askId.length).toBeGreaterThan(0);
    expect(events[0]).toEqual(['d-ask', 'parked']);

    const [selfSt] = svc.resolveAsk(askId, { decision: 'approve', approver: 'prep-1' }, cb);
    expect(selfSt).toBe(403);

    const [okSt] = svc.resolveAsk(askId, { decision: 'approve', approver: 'rev-2' }, cb);
    expect(okSt).toBe(200);
    expect(events[1]).toEqual(['d-ask', 'unparked']);

    const [dupSt] = svc.resolveAsk(askId, { decision: 'deny', approver: 'rev-2' }, cb);
    expect(dupSt).toBe(409);

    const ledger = new Ledger({ persistencePath: null });
    const rec: DispatchRecord = {
      id: 'disp-ledger-1',
      envelopeId: 'env-1',
      correlationId: 'corr-1',
      status: 'recorded',
      mode: 'dry-run',
      target: 'agent',
      machineId: 'm1',
      sequenceIds: ['s1'],
      ragStatusCode: 'RED',
      processStatus: 'error',
      attempts: 0,
      createdAt: 1,
      updatedAt: 1,
      providerReceipt: null,
      error: null,
      semantics: { machineIri: null, sequenceIri: null, actionCode: null },
      replayOf: null,
      clock: null,
      envelope: {
        schemaVersion: '1.0.0',
        envelopeType: 'ces.terminal.event',
        envelopeId: 'env-1',
        correlationId: 'corr-1',
        emittedAtMs: 1,
        source: { engine: 'PE', observedEngine: 'RE', endpoint: 'https://127.0.0.1:5001' },
        ces: {
          machineId: 'm1',
          machineName: 'M1',
          machineCode: 'M1',
          sequenceId: 's1',
          sequenceName: 's1',
          outputIndex: 0,
          stepNumber: 0,
          perceptualMapping: { output: { offset: 0, length: 1 } },
          provenance: [],
          deprecation: null,
        },
        outputVector: { values: [1], encoding: 'vector', semantics: [], assertedLabel: 'cell_0' },
        projection: null,
        governance: null,
      } as unknown as TriggerEnvelope,
    };
    ledger.append(rec);
    const parked = ledger.update(rec.id, { status: 'parked' });
    expect(parked?.status).toBe('parked');
    const unparked = ledger.update(rec.id, { status: 'unparked' });
    expect(unparked?.status).toBe('unparked');
  });
});

describe('A2AService K4-K6 and K9-K11 remainder', () => {
  it('resolves directory agents, dispatches with K7/K11 checks, gates K5 ingress, wraps MCP, and exposes telemetry/AgBOM', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ts-a2a-k6-'));
    const dirFile = join(tmpDir, 'integrations.json');
    writeFileSync(
      dirFile,
      JSON.stringify({
        a2a: { agents: { localLangChainStack: { url: 'https://127.0.0.1:8090', mtls: true } } },
      }),
      'utf8',
    );
    const svc = new A2AService('inst-ts-k4-0001', 3004, { RE_A2A_DIRECTORY_PATH: dirFile });
    rmSync(tmpDir, { recursive: true, force: true });

    expect(svc.resolveAgent('localLangChainStack')?.['url']).toBe('https://127.0.0.1:8090');
    expect(svc.resolveAgent('missing-agent')).toBeNull();

    const events: Array<[string, string]> = [];
    let seenUrl = '';
    let seenMsgId = '';
    const dOk = await svc.dispatchA2a(
      { dispatchId: 'disp-k4-1', agentId: 'localLangChainStack', skill: 'ifrs-steward' },
      (d, s) => events.push([d, s]),
      async (url, _hdrs, rpc) => {
        seenUrl = url;
        const msg = (rpc['params'] as Record<string, unknown>)['message'] as Record<string, unknown>;
        seenMsgId = String(msg['messageId'] ?? '');
        return {
          jsonrpc: '2.0',
          id: rpc['id'],
          result: { task: { id: 'remote-ts-1', status: { state: 'TASK_STATE_COMPLETED' } } },
        };
      },
    );
    expect(dOk['status']).toBe('delivered');
    expect(seenUrl).toBe('https://127.0.0.1:8090');
    expect(seenMsgId).toBe('re:inst-ts-k4-0001:disp-k4-1:1');
    expect(events[events.length - 1]).toEqual(['disp-k4-1', 'delivered']);

    const dAsk = await svc.dispatchA2a({
      dispatchId: 'disp-k4-ask',
      agentId: 'localLangChainStack',
      requiresApproval: true,
    });
    expect(dAsk['status']).toBe('parked');

    const tlsSvc = new A2AService('inst-ts-tls', 3004, { RE_TLS: 'on' });
    const tlsFail = await tlsSvc.dispatchA2a({
      dispatchId: 'disp-tls-fail',
      targetUrl: 'http://a2a-negative.invalid:8090', // insecure-transport: negative-test
    });
    expect(tlsFail['status']).toBe('failed');
    expect(String(tlsFail['error'] ?? '')).toContain('tls_profile_violation');

    const hdrs = { 'a2a-version': '1.0', 'a2a-extensions': RE_EXTENSION_URI };
    const [badCode] = svc.handleRpc(hdrs, {
      jsonrpc: '2.0',
      id: 'k5-bad',
      method: 'SendMessage',
      params: {
        message: {
          messageId: 'm-k5-bad',
          metadata: { [RE_EXTENSION_URI]: { profile: ['frame'], frame: { assetId: 'a1' } } },
        },
      },
    });
    expect(badCode).toBe(400);

    let commits = 0;
    const [goodCode] = svc.handleRpc(
      hdrs,
      {
        jsonrpc: '2.0',
        id: 'k5-good',
        method: 'SendMessage',
        params: {
          message: {
            messageId: 'm-k5-good',
            contextId: 'sess-k5',
            parts: [{ data: { values: { risk: 0.25 } } }],
            metadata: {
              [RE_EXTENSION_URI]: {
                profile: ['dispatch', 'frame'],
                dispatch: { dispatchId: 'd-k5-good' },
                frame: {
                  assetId: 'asset-k5',
                  continuation: { continuationId: 'k1', generation: 1 },
                },
              },
            },
          },
        },
      },
      undefined,
      () => {
        commits += 1;
      },
    );
    expect(goodCode).toBe(200);
    expect(commits).toBe(1);

    const mcpRes = svc.wrapMcpCall(
      'sess-mcp',
      'resources/read',
      { uri: 'https://pod.test/a.ttl' },
      (m) => ({ method: m, ok: true }),
    );
    expect(mcpRes['allowed']).toBe(true);
    expect(mcpRes['hook']).toBe('protocols/MCP/resources/read');

    const st = svc.statusJson();
    const tele = st['telemetry'] as Record<string, unknown>;
    const agbom = st['agbom'] as Record<string, unknown>;
    expect(Number(tele['dispatchesTotal'] ?? 0)).toBeGreaterThanOrEqual(2);
    expect(Number(tele['mcpCallsTotal'] ?? 0)).toBeGreaterThanOrEqual(1);
    expect(agbom['mcpWrapped']).toBe(true);
  });
});
