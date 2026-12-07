import { describe, expect, it } from 'vitest';
import express from 'express';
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
import { mountAcsGuardian } from '../acs/http.js';
import {
  AcsVoteOrchestrator,
  resolveQuorumVote,
  type OrchestratorTransport,
  type QuorumEngineInstance,
  type SignedInstanceVote,
} from '../acs/orchestrator.js';

describe('OWASP ACS 3-Instance Quorum Orchestrator, Warm Pool & Verdict Resolution (#382-#384)', () => {
  const keyA = Buffer.from(sha256Hex('instance-key-a'), 'hex');
  const keyB = Buffer.from(sha256Hex('instance-key-b'), 'hex');
  const keyC = Buffer.from(sha256Hex('instance-key-c'), 'hex');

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

  it('reaches 3-of-3 quorum across heterogeneous or homogeneous breeds and denies splits/unverified (#382, #384)', async () => {
    const hetInstances: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
    ];
    const homoInstances: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'cpp-2', runtime: 'cpp', re_url: 'https://127.0.0.1:5004', status: 'running' },
      { id: 'cpp-3', runtime: 'cpp', re_url: 'https://127.0.0.1:5005', status: 'running' },
    ];

    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
      ['cpp-2', keyB],
      ['cpp-3', keyC],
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

    // Heterogeneous 3-of-3 agreement
    const agreeHet = await orch.vote(hookCtx, { machineId: 'M1' });
    expect(agreeHet.disposition).toBe('allow');
    expect(agreeHet.resolution.quorum).toBe('3-of-3');
    expect(coldStarts).toHaveLength(3);
    expect(released).toHaveLength(3);
    expect(orch.listIncidents()).toHaveLength(0);

    // Homogeneous 3x cpp agreement
    activePool = homoInstances;
    const agreeHomo = await orch.vote({ ...hookCtx, requestId: 'req-q-2' });
    expect(agreeHomo.disposition).toBe('allow');
    expect(agreeHomo.resolution.quorum).toBe('3-of-3');

    // Split vote (2 allow / 1 deny) -> DENY + engine_disagreement incident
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

    // Direct resolveQuorumVote check on incomplete triad
    const incomplete = resolveQuorumVote('v-inc', 'c', 'x', [], keys);
    expect(incomplete.verdict).toBe('deny');
    expect(incomplete.reason_code).toBe('instance_unverified');
    expect(incomplete.incident?.kind).toBe('instance_unverified');
  });

  it('measures vote latency against timeout_config and falls back to snapshot warm pool (#383)', async () => {
    const triad: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
    ];
    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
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
      instances: () => triad,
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
    expect(coldCount).toBe(3);
    expect(orch.latencySnapshot().budgetExceededCount).toBe(1);
    expect(orch.latencySnapshot().warmPoolActive).toBe(true);
    expect(restoredSnapshots.some((r) => r.snap === 'snap-acs-v1')).toBe(true);

    // Second vote uses warm pool with zero cold instantiations and fast latency
    const second = await orch.vote({ ...hookCtx, requestId: 'req-lat-2' });
    expect(second.disposition).toBe('allow');
    expect(coldCount).toBe(3); // unchanged!
    expect(orch.latencySnapshot().warmPoolHits).toBe(1);
    expect(orch.latencySnapshot().lastVoteLatencyMs!).toBeLessThanOrEqual(50);
  });

  it('wires orchestrator incidents and latency routes into signed HTTP ACS endpoint (#382-#384)', async () => {
    const triad: QuorumEngineInstance[] = [
      { id: 'cpp-1', runtime: 'cpp', re_url: 'https://127.0.0.1:5001', status: 'running' },
      { id: 'lsp-1', runtime: 'lsp', re_url: 'https://127.0.0.1:5002', status: 'running' },
      { id: 'scala-1', runtime: 'scala', re_url: 'https://127.0.0.1:5003', status: 'running' },
    ];
    const keys = new Map<string, Buffer>([
      ['cpp-1', keyA],
      ['lsp-1', keyB],
      ['scala-1', keyC],
    ]);
    const nowMs = 1_765_070_500_000;
    const masterKey = Buffer.from(sha256Hex('http-orch-master'), 'hex');
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => nowMs });
    const orch = new AcsVoteOrchestrator({
      instances: () => triad,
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
    mountAcsGuardian(app, { endpoint: ep, orchestrator: orch, useOrchestratorEvaluator: true });

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      const hello = await fetch(`${base}/api/acs`, {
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

      const voteResp = await fetch(`${base}/api/acs`, {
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

      const incResp = await fetch(`${base}/api/acs/incidents`);
      const incJson = (await incResp.json()) as { incidents: Array<{ kind: string }> };
      expect(incJson.incidents).toHaveLength(1);
      expect(incJson.incidents[0].kind).toBe('engine_disagreement');

      const latResp = await fetch(`${base}/api/acs/latency`);
      const latJson = (await latResp.json()) as { count: number };
      expect(latJson.count).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
