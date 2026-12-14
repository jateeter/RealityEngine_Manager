import { describe, expect, it } from 'vitest';
import type { AgentDispatch, AgentLifecycle } from '../instantiation/agents.js';
import {
  A2AAgent,
  RE_A2A_EXTENSION_URI,
  assertAllowedAgentScopes,
  assistantIdForClone,
  type A2AAssistantSpec,
  type A2AClient,
  type A2AMessageRequest
} from '../instantiation/a2a.js';

const CAPABILITY = 'eyJhbGciOiJFZERTQSJ9.capability-for-gov01.sig';
const dispatchOf = (over: Partial<AgentDispatch> = {}): AgentDispatch => ({
  frameId: 'frame-gov-1',
  continuationId: 'k0',
  capability: CAPABILITY,
  scopes: ['frame:read', 'frame:return', 'pod:read'],
  clone: {
    cloneId: 'GOV01_impact-dossier-lifecycle.cpp-1.env-1',
    engineId: 'cpp-1',
    templateId: 'GOV01_impact-dossier-lifecycle',
    envelopeId: 'env-1'
  },
  ...over
});

function world({ approved = false, taskState = 'TASK_STATE_COMPLETED', sendFails = false } = {}) {
  const ops: string[] = [];
  const created: A2AAssistantSpec[] = [];
  const sent: A2AMessageRequest[] = [];
  let written: unknown = null;

  const lifecycle: AgentLifecycle = {
    async frame(id, cap) {
      ops.push(`frame ${id}`);
      expect(cap).toBe(CAPABILITY);
      return {
        documents: [{ uri: 'https://assets-css.localhost:13443/alice/assets/dossier.json', sha256: 'abc123', revision: 'r1' }],
        action: 'assemble-dossier',
        observed: { approved }
      };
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
      return { assistantId: spec.assistantId, version: 1 };
    },
    async sendMessage(req) {
      ops.push(`send ${req.assistantId}`);
      sent.push(req);
      if (sendFails) throw new Error('a2a SendMessage: 503');
      return {
        taskId: 'task-42',
        state: taskState,
        text: '```json\n{"dossierReady":true,"summary":"assembled","unresolvedSections":[]}\n```'
      };
    },
    async deleteAssistant(assistantId) {
      ops.push(`delete ${assistantId}`);
    }
  };

  return { ops, created, sent, lifecycle, a2a, written: () => written };
}

describe('A2AAgent (GOV-R21 / GOV-R27)', () => {
  it('creates a frame-scoped assistant, sends A2A SendMessage with re-a2a-v0.1 extension, deletes it, and writes return', async () => {
    const w = world();
    const agent = new A2AAgent(w.lifecycle, w.a2a, {
      behaviorMap: { 'GOV01_impact-dossier-lifecycle': 'aigov-dossier-preparer' }
    });
    const res = await agent.dispatch(dispatchOf());

    expect(w.ops).toEqual([
      'frame frame-gov-1',
      'read https://assets-css.localhost:13443/alice/assets/dossier.json',
      'create GOV01_impact-dossier-lifecycle.cpp-1.env-1',
      'send GOV01_impact-dossier-lifecycle.cpp-1.env-1',
      'delete GOV01_impact-dossier-lifecycle.cpp-1.env-1',
      'return'
    ]);

    expect(w.created[0]).toMatchObject({
      assistantId: 'GOV01_impact-dossier-lifecycle.cpp-1.env-1',
      graphId: 'GOV01_impact-dossier-lifecycle',
      frameId: 'frame-gov-1',
      behaviorId: 'aigov-dossier-preparer',
      capabilityScope: ['frame:read', 'frame:return', 'pod:read']
    });

    // Capability goes in req.capability (Authorization header), NEVER in text or re-a2a-v0.1 extension.
    expect(w.sent[0].capability).toBe(CAPABILITY);
    expect(w.sent[0].text).not.toContain(CAPABILITY);
    expect(JSON.stringify(w.sent[0].extension)).not.toContain(CAPABILITY);
    expect(w.sent[0].extension).toMatchObject({
      profile: ['dispatch', 'frame'],
      dispatch: { skill: 'aigov-dossier-preparer', instanceUuid: 'cpp-1' },
      frame: { assetId: 'frame-gov-1', continuation: { continuationId: 'k0' } }
    });

    const returned = w.written() as Record<string, unknown>;
    expect(returned).toMatchObject({
      agent: 'a2a',
      behaviorId: 'aigov-dossier-preparer',
      taskId: 'task-42',
      taskState: 'TASK_STATE_COMPLETED',
      answer: { dossierReady: true, summary: 'assembled', unresolvedSections: [] }
    });
    expect(JSON.stringify(returned)).not.toContain('ISO/IEC 42005 draft');
    expect(res.requestReview).toBe(true);
  });

  it('T15: refuses forbidden approval/resume/facts scopes before contacting lifecycle or A2A', async () => {
    const w = world();
    const agent = new A2AAgent(w.lifecycle, w.a2a);
    for (const badScope of ['frame:approve', 'continuation:resume', 'frame:facts', 'disposition:write']) {
      await expect(agent.dispatch(dispatchOf({ scopes: ['frame:read', badScope] }))).rejects.toThrow(/T15 refusal/);
    }
    expect(w.ops).toEqual([]);
  });

  it('deletes the assistant and writes no return on A2A transport or failed-task error', async () => {
    const w1 = world({ sendFails: true });
    await expect(new A2AAgent(w1.lifecycle, w1.a2a).dispatch(dispatchOf())).rejects.toThrow('503');
    expect(w1.ops[w1.ops.length - 1]).toBe('delete GOV01_impact-dossier-lifecycle.cpp-1.env-1');
    expect(w1.ops).not.toContain('return');

    const w2 = world({ taskState: 'TASK_STATE_FAILED' });
    await expect(new A2AAgent(w2.lifecycle, w2.a2a).dispatch(dispatchOf())).rejects.toThrow(/TASK_STATE_FAILED/);
    expect(w2.ops[w2.ops.length - 1]).toBe('delete GOV01_impact-dossier-lifecycle.cpp-1.env-1');
    expect(w2.ops).not.toContain('return');
  });

  it('asks for no second review when already approved and skips document reads without pod:read', async () => {
    const w = world({ approved: true });
    const res = await new A2AAgent(w.lifecycle, w.a2a).dispatch(dispatchOf({ scopes: ['frame:read', 'frame:return'] }));
    expect(res.requestReview).toBe(false);
    expect(w.ops.some((o) => o.startsWith('read '))).toBe(false);
  });

  it('exports the pinned re-a2a-v0.1 extension URI and sanitizes assistant IDs', () => {
    expect(RE_A2A_EXTENSION_URI).toContain('re-a2a-v0.1');
    expect(assistantIdForClone('GOV01/weird id')).toBe('GOV01-weird-id');
    expect(() => assertAllowedAgentScopes(['frame:read', 'frame:return'])).not.toThrow();
  });
});

describe('instantiationConfig: A2A driver', () => {
  it('parses INSTANTIATION_A2A_URL, fallback URLs and behavior map', async () => {
    const { instantiationConfig } = await import('../instantiation/http.js');
    const c1 = instantiationConfig({
      INSTANTIATION_AGENT: 'a2a',
      INSTANTIATION_A2A_URL: 'https://127.0.0.1:8090',
      INSTANTIATION_A2A_BEHAVIORS: JSON.stringify({ 'GOV01_impact-dossier-lifecycle': 'aigov-dossier-preparer' })
    });
    expect(c1.agent).toBe('a2a');
    expect(c1.a2a.baseUrl).toBe('https://127.0.0.1:8090');
    expect(c1.a2a.behaviorMap).toEqual({ 'GOV01_impact-dossier-lifecycle': 'aigov-dossier-preparer' });

    const c2 = instantiationConfig({ LANGCHAIN_A2A_URL: 'https://langchain:8090' });
    expect(c2.a2a.baseUrl).toBe('https://langchain:8090');
  });
});
