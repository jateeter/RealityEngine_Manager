import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AxiosInstance } from 'axios';
import { sha256Hex, sha256Jcs, signInstanceVerdict } from '../acs/crypto.js';
import type { HookEvalContext } from '../acs/endpoint.js';
import { mountAcsGuardian } from '../acs/http.js';
import {
  AcsVoteOrchestrator,
  instanceKeysFromFile,
  voteContext,
  type QuorumEngineInstance,
} from '../acs/orchestrator.js';

// SURFACE_SPEC 1.7.0 (RealityEngine_CI#1175): each voter answers
// POST /api/engine/process with acsVote, commits nothing, and signs its own
// verdict. fixtures/acs-vote-golden.json is RealityEngine_CI's
// config/acs-vote-golden.json, copied.
const golden = JSON.parse(
  readFileSync(new URL('./fixtures/acs-vote-golden.json', import.meta.url), 'utf8'),
) as {
  policyDigest: string;
  cases: { name: string; acsVote: Record<string, unknown>; acsVerdict: Record<string, unknown> }[];
};

const timeoutConfig = { decision_timeout_ms: 1000, handshake_timeout_ms: 1000, on_decision_failure: 'deny' as const };

function hookCtx(hook: string, payload: unknown, metadata: unknown, agentId = 'mcp-client', sessionId = 'mcp-http'): HookEvalContext {
  return { hook, sessionId, agentId, requestId: 'r-1', timeoutConfig, params: { payload, metadata } };
}

const VOTERS_FIXTURE: QuorumEngineInstance[] = ['cpp', 'lsp', 'scala', 'rust', 'go'].map((runtime) => ({
  id: `${runtime}-1`,
  runtime,
  re_url: `https://${runtime}.test`,
  instance_uuid: `uuid-${runtime}`,
}));
const keyOf = (uuid: string) => Buffer.from(sha256Hex(`key-${uuid}`), 'hex');

/** Five engines behind one fake client: each signs with its own key, as the spec says. */
function fakeEngines(opts: { corpusDigest: string; tamper?: (runtime: string, v: Record<string, unknown>) => unknown }) {
  const calls: string[] = [];
  const client = {
    async post(url: string, body: { acsVote: Record<string, unknown> }) {
      calls.push(url);
      const runtime = new URL(url).hostname.split('.')[0];
      const { voteId, ...ctx } = body.acsVote;
      const signed = {
        voteId: voteId as string,
        instanceUuid: `uuid-${runtime}`,
        corpusDigest: opts.corpusDigest,
        contextDigest: sha256Jcs(ctx),
        verdict: 'allow' as const,
        chainHash: sha256Jcs({ voteId, hook: ctx['hook'], disposition: 'allow', ruleId: 'r' }),
      };
      const v = { ...signed, signature: signInstanceVerdict(keyOf(signed.instanceUuid), signed), disposition: 'allow', ruleId: 'r' };
      return { data: opts.tamper ? opts.tamper(runtime, v) : { result: { acsVerdict: v } } };
    },
  };
  return { client: client as unknown as AxiosInstance, calls };
}

function keysFile(uuids: string[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'acs-keys-')), 'keys.json');
  writeFileSync(path, JSON.stringify(Object.fromEntries(uuids.map((u) => [u, keyOf(u).toString('hex')]))));
  return path;
}

describe('ACS votes signed by the engines (SURFACE_SPEC 1.7.0, RealityEngine_CI#1175)', () => {
  it('builds the context every voter digests: the golden contextDigest', () => {
    for (const c of golden.cases.slice(0, 3)) {
      const v = c.acsVote as { hook: string; request: unknown; metadata: unknown; caller: { agentId: string; sessionId: string } };
      const ctx = voteContext(hookCtx(v.hook, v.request, v.metadata, v.caller.agentId, v.caller.sessionId));
      expect(sha256Jcs(ctx), c.name).toBe(c.acsVerdict['contextDigest']);
    }
  });

  it('asks /api/engine/process alone and stands only on five verified engine signatures', async () => {
    const uuids = VOTERS_FIXTURE.map((i) => i.instance_uuid!);
    const { client, calls } = fakeEngines({ corpusDigest: golden.policyDigest });
    const orch = new AcsVoteOrchestrator({
      instances: () => VOTERS_FIXTURE,
      httpClient: client,
      policyDigest: golden.policyDigest,
      instanceKeysSource: instanceKeysFromFile(keysFile(uuids)),
    });
    const r = await orch.vote(hookCtx('protocols/MCP/tools/call', { name: 're.read_state' }, {}));
    expect(r.resolution.quorum).not.toBe('none');
    expect(r.disposition).toBe('allow');
    // No reset, no restore, no perceive: one process call per voter.
    expect(calls.sort()).toEqual(VOTERS_FIXTURE.map((i) => `${i.re_url}/api/engine/process`).sort());
  });

  it('denies a vote with a key missing, a foreign policy, an unsigned answer or a wrong UUID', async () => {
    const uuids = VOTERS_FIXTURE.map((i) => i.instance_uuid!);
    const run = async (o: { keys?: string[]; corpusDigest?: string; tamper?: (rt: string, v: Record<string, unknown>) => unknown }) => {
      const { client } = fakeEngines({ corpusDigest: o.corpusDigest ?? golden.policyDigest, tamper: o.tamper });
      const orch = new AcsVoteOrchestrator({
        instances: () => VOTERS_FIXTURE,
        httpClient: client,
        policyDigest: golden.policyDigest,
        instanceKeysSource: instanceKeysFromFile(keysFile(o.keys ?? uuids)),
      });
      return orch.vote(hookCtx('protocols/MCP/tools/call', { name: 're.read_state' }, {}));
    };
    const missingKey = await run({ keys: uuids.slice(1) });
    expect(missingKey.disposition).toBe('deny');
    expect(missingKey.resolution.incident?.detail).toMatch(/^missing_key:/);

    const foreignPolicy = await run({ corpusDigest: 'f'.repeat(64) });
    expect(foreignPolicy.disposition).toBe('deny');
    expect(foreignPolicy.resolution.incident?.detail).toMatch(/^digest_mismatch:/);

    // The pre-1.7.0 answer: an RE's perceive reply, which nothing may sign for it.
    const unsigned = await run({ tamper: (rt, v) => (rt === 'scala' ? { blocked: false } : { result: { acsVerdict: v } }) });
    expect(unsigned.disposition).toBe('deny');
    expect(unsigned.resolution.incident?.detail).toBe('incomplete_quorum:4');

    const wrongUuid = await run({ tamper: (rt, v) => ({ result: { acsVerdict: rt === 'go' ? { ...v, instanceUuid: 'uuid-cpp' } : v } }) });
    expect(wrongUuid.disposition).toBe('deny');
  });

  it('refuses to start the orchestrator without a policy to check the voters against', () => {
    const routes: string[] = [];
    const app = { post: (p: string) => routes.push(p), get: (p: string) => routes.push(p) } as never;
    const { endpoint } = mountAcsGuardian(app, { instances: () => VOTERS_FIXTURE, useOrchestratorEvaluator: true, policy: null });
    const status = endpoint.statusJson();
    expect(status['ready']).toBe(false);
    expect(String(status['startup_error'])).toMatch(/RE_ACS_POLICY_PATH/);
  });

  it('reads RE_ACS_INSTANCE_KEYS_FILE, and no file is no keys', () => {
    expect(instanceKeysFromFile(undefined)().size).toBe(0);
    expect(instanceKeysFromFile('/nonexistent/keys.json')().size).toBe(0);
    const keys = instanceKeysFromFile(keysFile(['uuid-a', 'uuid-b']))();
    expect([...keys.keys()].sort()).toEqual(['uuid-a', 'uuid-b']);
  });
});
