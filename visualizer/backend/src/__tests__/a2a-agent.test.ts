import { describe, expect, it } from 'vitest';
import type { AgentDispatch, AgentLifecycle } from '../instantiation/agents.js';
import {
  A2AAgent,
  RE_A2A_EXTENSION_URI,
  assertAllowedAgentScopes,
  assistantIdForClone,
  canonical,
  returnPart,
  type A2AAgentOptions,
  type A2AAssistantSpec,
  type A2AClient,
  type A2AMessageRequest
} from '../instantiation/a2a.js';

const CAPABILITY = 'eyJhbGciOiJFZERTQSJ9.capability-for-gov01.sig';
const UUID = '0b5f2f7e-2f60-4d8e-9a43-1c1f3c1f9e01';
const CLONE_ID = 'GOV01_impact-dossier-lifecycle.cpp-1.env-1';
const DOCS = [{ uri: 'https://assets-css.localhost:13443/alice/assets/dossier.json', sha256: 'abc123', revision: 'r1' }];
const CLONE_MACHINE = { id: CLONE_ID, cloneOf: 'GOV01_impact-dossier-lifecycle', assetId: 'frame-gov-1', envelopeId: 'env-1' };

const dispatchOf = (over: Partial<AgentDispatch> = {}): AgentDispatch => ({
  frameId: 'frame-gov-1',
  continuationId: 'k0',
  generation: 3,
  capability: CAPABILITY,
  scopes: ['frame:read', 'frame:return', 'pod:read'],
  clone: { cloneId: CLONE_ID, engineId: 'cpp-1', templateId: 'GOV01_impact-dossier-lifecycle', envelopeId: 'env-1' },
  ...over
});

const echoOf = (generation = 3) => ({ assetId: 'frame-gov-1', continuationId: 'k0', generation, documents: DOCS.map(({ uri, revision, sha256 }) => ({ uri, revision, sha256 })) });

function world({ approved = false, taskState = 'TASK_STATE_COMPLETED', sendFails = false, outcome = 'return', echo = echoOf() as unknown, noReturn = false } = {}) {
  const ops: string[] = [];
  const created: A2AAssistantSpec[] = [];
  const sent: A2AMessageRequest[] = [];
  let written: unknown = null;

  const lifecycle: AgentLifecycle = {
    async frame(id, cap) {
      ops.push(`frame ${id}`);
      expect(cap).toBe(CAPABILITY);
      return { documents: DOCS, action: 'assemble-dossier', observed: { approved } };
    },
    async readDocument(uri) {
      ops.push(`read ${uri}`);
      return Buffer.from('{"assessment":"ISO/IEC 42005 draft"}');
    },
    async writeReturn(id, cap, value) {
      ops.push('return');
      expect(cap).toBe(CAPABILITY);
      written = value;
    }
  };

  const a2a: A2AClient = {
    async createAssistant(spec) {
      ops.push(`create ${spec.assistantId}`);
      created.push(spec);
      return { assistantId: spec.assistantId, version: 1, behaviorId: 'impact-dossier-lifecycle' };
    },
    async sendMessage(req) {
      ops.push(`send ${req.assistantId}`);
      sent.push(req);
      if (sendFails) throw new Error('a2a SendMessage: 503');
      const data = { outcome, return: { response: 'assembled' }, values: { dossier_ready: 1 }, echo, ...(outcome === 'fail' ? { reason: 'no evidence' } : {}) };
      return {
        taskId: 'task-42',
        state: taskState,
        text: 'dossier_ready: 1 rationale: assembled',
        artifacts: noReturn ? [] : [{ name: 'response', parts: [{ text: 'dossier_ready: 1' }] }, { name: 'return', parts: [{ data }] }]
      };
    },
    async deleteAssistant(assistantId) {
      ops.push(`delete ${assistantId}`);
    }
  };

  const opts: A2AAgentOptions = {
    async machineOf(engineId, cloneId) {
      ops.push(`machine ${engineId} ${cloneId}`);
      return CLONE_MACHINE;
    },
    instanceUuidOf: (engineId) => (engineId === 'cpp-1' ? UUID : undefined)
  };

  return { ops, created, sent, lifecycle, a2a, opts, written: () => written };
}

const agentOf = (w: ReturnType<typeof world>) => new A2AAgent(w.lifecycle, w.a2a, w.opts);

describe('A2AAgent: the workflow step over A2A (RealityEngine_CI#841)', () => {
  it('derives the clone agent from the clone, sends the frame profile, checks the echo and writes the return', async () => {
    const w = world();
    const res = await agentOf(w).dispatch(dispatchOf());

    expect(w.ops).toEqual([
      'frame frame-gov-1',
      'read https://assets-css.localhost:13443/alice/assets/dossier.json',
      `machine cpp-1 ${CLONE_ID}`,
      `create ${CLONE_ID}`,
      `send ${CLONE_ID}`,
      `delete ${CLONE_ID}`,
      'return'
    ]);
    // The assistant is created from the clone's own machine; no behavior is named.
    expect(w.created[0]).toMatchObject({ assistantId: CLONE_ID, frameId: 'frame-gov-1', machine: CLONE_MACHINE,
      capabilityScope: ['frame:read', 'frame:return', 'pod:read'] });
    expect(w.created[0]).not.toHaveProperty('behaviorId');

    // Capability goes in req.capability (Authorization header), NEVER in text or the extension.
    expect(w.sent[0].capability).toBe(CAPABILITY);
    expect(w.sent[0].text).not.toContain(CAPABILITY);
    expect(JSON.stringify(w.sent[0].extension)).not.toContain(CAPABILITY);
    expect(w.sent[0].contextId).toBe('re:ctx:frame:frame-gov-1:k0');
    expect(w.sent[0].extension).toEqual({
      profile: ['dispatch', 'frame'],
      dispatch: { instanceUuid: UUID, dispatchId: 'env-1', envelopeId: 'env-1', machineId: CLONE_ID, skill: 'impact-dossier-lifecycle' },
      context: { scope: 'frame', contextId: 're:ctx:frame:frame-gov-1:k0' },
      frame: { assetId: 'frame-gov-1', documents: echoOf().documents, action: 'assemble-dossier', continuation: { continuationId: 'k0', generation: 3 } }
    });

    const returned = w.written() as Record<string, unknown>;
    expect(returned).toMatchObject({
      agent: 'a2a', behaviorId: 'impact-dossier-lifecycle', taskId: 'task-42', taskState: 'TASK_STATE_COMPLETED',
      outcome: 'return', return: { response: 'assembled' }, values: { dossier_ready: 1 }
    });
    expect(JSON.stringify(returned)).not.toContain('ISO/IEC 42005 draft');
    expect(res.requestReview).toBe(true);
  });

  it('fails the step, writing no return, when the echo is not the frame identity sent', async () => {
    for (const echo of [echoOf(2), { ...echoOf(), assetId: 'frame-other' }, null]) {
      const w = world({ echo });
      await expect(agentOf(w).dispatch(dispatchOf())).rejects.toThrow(/echo/);
      expect(w.ops).not.toContain('return');
    }
  });

  it('fails the step on a fail outcome, a missing return, or an engine without its UUID', async () => {
    const wf = world({ outcome: 'fail' });
    await expect(agentOf(wf).dispatch(dispatchOf())).rejects.toThrow(/no evidence/);
    expect(wf.ops).not.toContain('return');

    const wn = world({ noReturn: true });
    await expect(agentOf(wn).dispatch(dispatchOf())).rejects.toThrow(/§ 6.4 return/);

    const wu = world();
    await expect(agentOf(wu).dispatch(dispatchOf({ clone: { ...dispatchOf().clone, engineId: 'lsp-1' } }))).rejects.toThrow(/instance_uuid/);
    expect(wu.ops).toEqual([]);
  });

  it('a park asks for review even once approved', async () => {
    const w = world({ approved: true, outcome: 'park', taskState: 'TASK_STATE_INPUT_REQUIRED' });
    const res = await agentOf(w).dispatch(dispatchOf());
    expect(res.requestReview).toBe(true);
    expect(w.written()).toMatchObject({ outcome: 'park' });
  });

  it('T15: refuses forbidden approval/resume/facts scopes before contacting lifecycle or A2A', async () => {
    const w = world();
    for (const badScope of ['frame:approve', 'continuation:resume', 'frame:facts', 'disposition:write']) {
      await expect(agentOf(w).dispatch(dispatchOf({ scopes: ['frame:read', badScope] }))).rejects.toThrow(/T15 refusal/);
    }
    expect(w.ops).toEqual([]);
  });

  it('deletes the assistant and writes no return on A2A transport or failed-task error', async () => {
    const w1 = world({ sendFails: true });
    await expect(agentOf(w1).dispatch(dispatchOf())).rejects.toThrow('503');
    expect(w1.ops[w1.ops.length - 1]).toBe(`delete ${CLONE_ID}`);
    expect(w1.ops).not.toContain('return');

    const w2 = world({ taskState: 'TASK_STATE_FAILED' });
    await expect(agentOf(w2).dispatch(dispatchOf())).rejects.toThrow(/TASK_STATE_FAILED/);
    expect(w2.ops[w2.ops.length - 1]).toBe(`delete ${CLONE_ID}`);
    expect(w2.ops).not.toContain('return');
  });

  it('asks for no second review when already approved and skips document reads without pod:read', async () => {
    const w = world({ approved: true });
    const res = await agentOf(w).dispatch(dispatchOf({ scopes: ['frame:read', 'frame:return'] }));
    expect(res.requestReview).toBe(false);
    expect(w.ops.some((o) => o.startsWith('read '))).toBe(false);
  });

  it('exports the pinned extension URI, sanitizes assistant IDs, finds the return part and canonicalizes', () => {
    expect(RE_A2A_EXTENSION_URI).toContain('re-a2a-v0.1');
    expect(assistantIdForClone('GOV01/weird id')).toBe('GOV01-weird-id');
    expect(() => assertAllowedAgentScopes(['frame:read', 'frame:return'])).not.toThrow();
    expect(returnPart([{ parts: [{ text: 'x' }, { data: { outcome: 'return' } }] }])).toEqual({ outcome: 'return' });
    expect(returnPart([{ parts: [{ data: { other: 1 } }] }])).toBeNull();
    expect(canonical({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(canonical({ generation: 3.0 })).toBe(canonical({ generation: 3 }));
  });
});

describe('instantiationConfig: A2A driver', () => {
  it('parses INSTANTIATION_A2A_URL and fallback URLs', async () => {
    const { instantiationConfig } = await import('../instantiation/http.js');
    const c1 = instantiationConfig({ INSTANTIATION_AGENT: 'a2a', INSTANTIATION_A2A_URL: 'https://127.0.0.1:8090' });
    expect(c1.agent).toBe('a2a');
    expect(c1.a2a.baseUrl).toBe('https://127.0.0.1:8090');
    const c2 = instantiationConfig({ LANGCHAIN_A2A_URL: 'https://langchain:8090' });
    expect(c2.a2a.baseUrl).toBe('https://langchain:8090');
  });
});
