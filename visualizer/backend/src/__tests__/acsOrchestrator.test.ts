import { describe, expect, it } from 'vitest';
import express from 'express';
import { profileTlsFixture } from './support/profileTlsFixture.js';
import {
  deriveAcsSessionKey,
  sha256Hex,
  signInstanceVerdict,
  verifyAcsEnvelope,
} from '../acs/crypto.js';
import {
  ACS_VERSION,
  AcsGuardianEndpoint,
} from '../acs/endpoint.js';
import { acsVoteOrchestratorEnabled, mountAcsGuardian } from '../acs/http.js';
import {
  AcsVoteOrchestrator,
  resolveQuorumVote,
  type OrchestratorTransport,
  type QuorumEngineInstance,
  type SignedInstanceVote,
} from '../acs/orchestrator.js';

describe('OWASP ACS Voting-Set (5-of-5) Quorum Orchestrator, Warm Pool & Verdict Resolution (#382-#384)', () => {
  const keyA = Buffer.from(sha256Hex('instance-key-a'), 'hex');
  const keyB = Buffer.from(sha256Hex('instance-key-b'), 'hex');
  const keyC = Buffer.from(sha256Hex('instance-key-c'), 'hex');
  const keyD = Buffer.from(sha256Hex('instance-key-d'), 'hex');
  const keyE = Buffer.from(sha256Hex('instance-key-e'), 'hex');

  function makeSignedVote(
    inst: QuorumEngineInstance,
    key: Buffer,
    voteId: string,
    corpusDigest: string,
    contextDigest: string,
    verdict: 'allow' | 'deny' | 'ask' | 'defer',
  ): SignedInstanceVote {
    const chainHash = 'a'.repeat(64);
    const sig = signInstanceVerdict(key, {
      voteId,
      instanceUuid: inst.id,
      corpusDigest,
      contextDigest,
      verdict,
      chainHash,
    });
    return {
      voteId,
      instanceUuid: inst.id,
      runtime: inst.runtime,
      corpusDigest,
      contextDigest,
      verdict,
      chainHash,
      signature: sig,
    };
  }

  it('reaches 5-of-5 quorum across the voting set and denies splits/unverified (#382, #384, CI#839)', async () => {
    const hetInstances: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
      { id: 'rust-1', runtime: 'rust', re_url: 'https://127.0.0.1:5006', status: 'running' },
      { id: 'go-1', runtime: 'go', re_url: 'https://127.0.0.1:5007', status: 'running' },
    ];
    // Clones of one runtime are not the voting set, nor is a pool missing a voter.
    const homoInstances: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'cpp-2', runtime: 'cpp', re_url: 'https://127.0.0.1:5004', status: 'running' },
      { id: 'cpp-3', runtime: 'cpp', re_url: 'https://127.0.0.1:5005', status: 'running' },
      { id: 'cpp-4', runtime: 'cpp', re_url: 'https://127.0.0.1:5008', status: 'running' },
      { id: 'cpp-5', runtime: 'cpp', re_url: 'https://127.0.0.1:5009', status: 'running' },
    ];
    const missingGo = hetInstances.filter((i) => i.runtime !== 'go');

    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
      ['rust-1', keyD],
      ['go-1', keyE],
      ['cpp-2', keyB],
      ['cpp-3', keyC],
      ['cpp-4', keyD],
      ['cpp-5', keyE],
    ]);

    const coldStarts: string[] = [];
    const released: string[] = [];
    let verdictMode: 'agree' | 'split' | 'tamper' = 'agree';

    const transport: OrchestratorTransport = {
      async instantiateCold(inst) {
        coldStarts.push(inst.id);
      },
      async restoreWarmSnapshot() {
        // no-op
      },
      async evaluateInstance(inst, voteId, corpusDigest, contextDigest) {
        const key = keys.get(inst.id)!;
        const v: 'allow' | 'deny' =
          verdictMode === 'split' && inst.id === 'scala-1' ? 'deny' : 'allow';
        const signed = makeSignedVote(inst, key, voteId, corpusDigest, contextDigest, v);
        if (verdictMode === 'tamper' && inst.id === 'lsp-1') {
          return { ...signed, signature: 'f'.repeat(64) };
        }
        return signed;
      },
      async releaseInstance(inst) {
        released.push(inst.id);
      },
    };

    let activePool = hetInstances;
    const orch = new AcsVoteOrchestrator({
      instances: () => activePool,
      instanceKeys: keys,
      transport,
    });

    const hookCtx = {
      hook: 'steps/toolCallRequest',
      sessionId: 'sess-q',
      agentId: 'agent-q',
      requestId: 'req-q-1',
      timeoutConfig: { decision_timeout_ms: 5_000, handshake_timeout_ms: 5_000, on_decision_failure: 'deny' as const },
      params: {},
    };

    // 5-of-5 agreement across the voting set
    const agreeHet = await orch.vote(hookCtx, { machineId: 'M1' });
    expect(agreeHet.disposition).toBe('allow');
    expect(agreeHet.resolution.quorum).toBe('5-of-5');
    expect(coldStarts.sort()).toEqual(['cpp-1', 'go-1', 'lsp-1', 'rust-1', 'scala-1']);
    expect(released).toHaveLength(5);
    expect(orch.listIncidents()).toHaveLength(0);

    // Five cpp clones are one runtime, not the voting set: refused before any instance runs
    activePool = homoInstances;
    const homo = await orch.vote({ ...hookCtx, requestId: 'req-q-2' });
    expect(homo.disposition).toBe('deny');
    expect(homo.resolution.quorum).toBe('none');
    expect(homo.resolution.incident?.detail).toBe('insufficient_instances:1:missing=lsp,scala,rust,go');

    // A pool missing a voter is refused the same way
    activePool = missingGo;
    const noGo = await orch.vote({ ...hookCtx, requestId: 'req-q-2b' });
    expect(noGo.disposition).toBe('deny');
    expect(noGo.resolution.incident?.detail).toBe('insufficient_instances:4:missing=go');
    expect(coldStarts).toHaveLength(5);

    // Split vote (4 allow / 1 deny) -> DENY + engine_disagreement incident
    activePool = hetInstances;
    verdictMode = 'split';
    const splitRes = await orch.vote({ ...hookCtx, requestId: 'req-q-3' });
    expect(splitRes.disposition).toBe('deny');
    expect(splitRes.reason_code).toBe('engine_disagreement');
    const incsAfterSplit = orch.listIncidents();
    expect(incsAfterSplit[incsAfterSplit.length - 1]?.kind).toBe('engine_disagreement');

    // Tampered signature -> DENY + instance_unverified incident
    verdictMode = 'tamper';
    const tamperRes = await orch.vote({ ...hookCtx, requestId: 'req-q-4' });
    expect(tamperRes.disposition).toBe('deny');
    expect(tamperRes.reason_code).toBe('instance_unverified');
    const incsAfterTamper = orch.listIncidents();
    expect(incsAfterTamper[incsAfterTamper.length - 1]?.kind).toBe('instance_unverified');

    // Direct resolveQuorumVote check on an incomplete vote
    const incomplete = resolveQuorumVote('v-inc', 'c', 'x', [], keys);
    expect(incomplete.verdict).toBe('deny');
    expect(incomplete.reason_code).toBe('instance_unverified');
    expect(incomplete.incident?.kind).toBe('instance_unverified');
    expect(incomplete.incident?.detail).toBe('incomplete_quorum:0');
  });

  it('selects one running instance per voting runtime, never a follower (QUORUM_CONTRACT, CI#839)', () => {
    const pool: QuorumEngineInstance[] = [
      { id: 'ts-1', runtime: 'ts', re_url: 'https://127.0.0.1:5010', status: 'running' },
      { id: 'go-0', runtime: 'go', re_url: 'https://127.0.0.1:5011', status: 'running', role: 'follower' },
      { id: 'lsp-0', runtime: 'lsp', re_url: 'https://127.0.0.1:5012', status: 'stopped' },
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
      { id: 'rust-1', runtime: 'rust', re_url: 'https://127.0.0.1:5006', status: 'running' },
      { id: 'go-1', runtime: 'go', re_url: 'https://127.0.0.1:5007', status: 'running' },
      { id: 'cpp-2', runtime: 'cpp', re_url: 'https://127.0.0.1:5004', status: 'running' },
    ];
    const orch = new AcsVoteOrchestrator({ instances: () => pool, transport: {} as OrchestratorTransport });
    expect(orch.selectVoters().map((i) => i.id)).toEqual(['cpp-1', 'lsp-1', 'scala-1', 'rust-1', 'go-1']);
  });

  it('measures vote latency against timeout_config and falls back to snapshot warm pool (#383)', async () => {
    const voters: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
      { id: 'rust-1', runtime: 'rust', re_url: 'https://127.0.0.1:5006', status: 'running' },
      { id: 'go-1', runtime: 'go', re_url: 'https://127.0.0.1:5007', status: 'running' },
    ];
    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
      ['rust-1', keyD],
      ['go-1', keyE],
    ]);

    let nowMs = 1_765_070_000_000;
    const restoredSnapshots: Array<{ id: string; snap: string }> = [];
    let coldCount = 0;

    const transport: OrchestratorTransport = {
      async instantiateCold() {
        coldCount += 1;
        // Simulate slow cold deploy (120ms vs 50ms decision budget)
        nowMs += 40;
      },
      async restoreWarmSnapshot(inst, snapshotId) {
        restoredSnapshots.push({ id: inst.id, snap: snapshotId });
      },
      async evaluateInstance(inst, voteId, corpusDigest, contextDigest) {
        nowMs += 1;
        return makeSignedVote(inst, keys.get(inst.id)!, voteId, corpusDigest, contextDigest, 'allow');
      },
      async releaseInstance() {},
    };

    const orch = new AcsVoteOrchestrator({
      instances: () => voters,
      instanceKeys: keys,
      transport,
      now: () => nowMs,
      snapshotId: 'snap-acs-v1',
    });

    const hookCtx = {
      hook: 'steps/toolCallRequest',
      sessionId: 'sess-lat',
      agentId: 'agent-lat',
      requestId: 'req-lat-1',
      timeoutConfig: { decision_timeout_ms: 50, handshake_timeout_ms: 5_000, on_decision_failure: 'deny' as const },
      params: {},
    };

    // First vote runs cold, exceeds 50ms budget, triggers snapshot warm-pool fallback
    const first = await orch.vote(hookCtx);
    expect(first.disposition).toBe('allow');
    expect(coldCount).toBe(5);
    expect(orch.latencySnapshot().budgetExceededCount).toBe(1);
    expect(orch.latencySnapshot().warmPoolActive).toBe(true);
    expect(restoredSnapshots.some((r) => r.snap === 'snap-acs-v1')).toBe(true);

    // Second vote uses warm pool with zero cold instantiations and fast latency
    const second = await orch.vote({ ...hookCtx, requestId: 'req-lat-2' });
    expect(second.disposition).toBe('allow');
    expect(coldCount).toBe(5); // unchanged!
    expect(orch.latencySnapshot().warmPoolHits).toBe(1);
    expect(orch.latencySnapshot().lastVoteLatencyMs!).toBeLessThanOrEqual(50);
  });

  it('wires orchestrator incidents and latency routes into signed HTTP ACS endpoint (#382-#384)', async () => {
    const voters: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
      { id: 'rust-1', runtime: 'rust', re_url: 'https://127.0.0.1:5006', status: 'running' },
      { id: 'go-1', runtime: 'go', re_url: 'https://127.0.0.1:5007', status: 'running' },
    ];
    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
      ['rust-1', keyD],
      ['go-1', keyE],
    ]);
    const nowMs = 1_765_070_500_000;
    const masterKey = Buffer.from(sha256Hex('http-orch-master'), 'hex');
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => nowMs });
    const orch = new AcsVoteOrchestrator({
      instances: () => voters,
      instanceKeys: keys,
      now: () => nowMs,
      transport: {
        async instantiateCold() {},
        async restoreWarmSnapshot() {},
        async evaluateInstance(inst, voteId, c, x) {
          // Force a split on lsp-1 to verify incident recording via HTTP GET /api/acs/incidents
          const v = inst.id === 'lsp-1' ? 'deny' : 'allow';
          return makeSignedVote(inst, keys.get(inst.id)!, voteId, c, x, v);
        },
        async releaseInstance() {},
      },
    });

    const app = express();
    app.use(express.json());
    // The orchestrator decides only when asked to (RealityEngine_CI#1175).
    mountAcsGuardian(app, { endpoint: ep, orchestrator: orch, useOrchestratorEvaluator: true });

    const fixture = await profileTlsFixture(app);
    try {
      const base = fixture.base;

      const hello = await fixture.fetch(`${base}/api/acs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h1',
          method: 'handshake/hello',
          params: { acs_version: ACS_VERSION, session_id: 'sess-http-q', agent_id: 'agent-http-q' },
        }),
      });
      expect(hello.status).toBe(200);

      const voteResp = await fixture.fetch(`${base}/api/acs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'v1',
          method: 'steps/toolCallRequest',
          params: {
            acs_version: ACS_VERSION,
            request_id: 'req-v1',
            timestamp: nowMs,
            metadata: { session_id: 'sess-http-q', agent_id: 'agent-http-q' },
          },
        }),
      });
      const voteJson = (await voteResp.json()) as Record<string, unknown>;
      expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-http-q'), voteJson)).toBe(true);
      expect(voteJson['result']).toMatchObject({
        disposition: 'deny',
        reason_code: 'engine_disagreement',
      });

      const incResp = await fixture.fetch(`${base}/api/acs/incidents`);
      const incJson = (await incResp.json()) as { incidents: Array<{ kind: string }> };
      expect(incJson.incidents).toHaveLength(1);
      expect(incJson.incidents[0].kind).toBe('engine_disagreement');

      const latResp = await fixture.fetch(`${base}/api/acs/latency`);
      const latJson = (await latResp.json()) as { count: number };
      expect(latJson.count).toBe(1);
    } finally {
      await fixture.close();
    }
  });
  it('is opt-in: a default mount never asks the voters (RealityEngine_CI#1175)', async () => {
    const voters: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
      { id: 'rust-1', runtime: 'rust', re_url: 'https://127.0.0.1:5006', status: 'running' },
      { id: 'go-1', runtime: 'go', re_url: 'https://127.0.0.1:5007', status: 'running' },
    ];
    const nowMs = 1_765_070_600_000;
    const masterKey = Buffer.from(sha256Hex('http-orch-optin'), 'hex');
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => nowMs });
    const calls: string[] = [];
    const orch = new AcsVoteOrchestrator({
      instances: () => voters,
      now: () => nowMs,
      transport: {
        async instantiateCold(inst) { calls.push(`reset:${inst.id}`); },
        async restoreWarmSnapshot(inst) { calls.push(`restore:${inst.id}`); },
        async evaluateInstance(inst) { calls.push(`perceive:${inst.id}`); throw new Error('must not be asked'); },
        async releaseInstance() {},
      },
    });

    const app = express();
    app.use(express.json());
    mountAcsGuardian(app, { endpoint: ep, orchestrator: orch });

    const fixture = await profileTlsFixture(app);
    try {
      const base = fixture.base;
      await fixture.fetch(`${base}/api/acs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'h1', method: 'handshake/hello',
          params: { acs_version: ACS_VERSION, session_id: 'sess-optin', agent_id: 'agent-optin' },
        }),
      });
      const voteResp = await fixture.fetch(`${base}/api/acs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'v1', method: 'steps/toolCallRequest',
          params: {
            acs_version: ACS_VERSION, request_id: 'req-optin', timestamp: nowMs,
            metadata: { session_id: 'sess-optin', agent_id: 'agent-optin' },
          },
        }),
      });
      const voteJson = (await voteResp.json()) as Record<string, unknown>;
      expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-optin'), voteJson)).toBe(true);
      // The endpoint's own evaluator decided, and no voter was reset or stepped.
      expect(calls).toEqual([]);
      expect((voteJson['result'] as Record<string, unknown>)['reason_code']).not.toBe('instance_unverified');
      // The orchestrator's routes are still mounted.
      const status = await fixture.fetch(`${base}/api/acs/latency`);
      expect(status.status).toBe(200);
    } finally {
      await fixture.close();
    }
  });

  it('reads RE_ACS_VOTE_ORCHESTRATOR: on, true or 1; off otherwise (RealityEngine_CI#1175)', () => {
    expect(acsVoteOrchestratorEnabled({})).toBe(false);
    expect(acsVoteOrchestratorEnabled({ RE_ACS_VOTE_ORCHESTRATOR: '' })).toBe(false);
    expect(acsVoteOrchestratorEnabled({ RE_ACS_VOTE_ORCHESTRATOR: 'off' })).toBe(false);
    for (const v of ['on', 'ON', 'true', '1', ' on ']) {
      expect(acsVoteOrchestratorEnabled({ RE_ACS_VOTE_ORCHESTRATOR: v })).toBe(true);
    }
  });
});
