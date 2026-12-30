import { describe, expect, it } from 'vitest';
import { SimulatedAgent, type AgentDriver, type AgentLifecycle } from '../instantiation/agents.js';
import { InstantiationController, envelopeOf, type Clone, type Continuation, type Engines, type FrameSummary, type Lifecycle, type Reply } from '../instantiation/controller.js';
import { machineIdOf, successorOf, type TemplateMachine } from '../instantiation/successor.js';
import { engineBands, metricsText } from '../instantiation/http.js';

const last = <T>(xs: T[]): T => xs[xs.length - 1];

const handoff = (source: string, target: string, assetTypeId?: string) =>
  ({ type: 'document-workflow-handoff', sourceMachine: source, targetMachine: target, ...(assetTypeId ? { assetTypeId } : {}) });

// Two IFRS-like templates: the verifier hands off to the arbiter, which hands off to nothing.
const TEMPLATES: Record<string, TemplateMachine> = {
  [machineIdOf('IFRS_Sec01_Verifier')]: { id: machineIdOf('IFRS_Sec01_Verifier'), metadata: { interconnections: [
    { type: 'published-domain-bus-producer', targetMachineFile: 'X.json' },
    handoff('IFRS_Sec01_Verifier', 'IFRS_Sec03_Arbiter', 'COMPLIANCE-REVIEW'),
    handoff('IFRS_Sec01_Verifier', 'IFRS_Sec09_Checklist', 'DISCLOSURE-CHECKLIST'),
    handoff('Someone_Else', 'IFRS_Elsewhere')
  ] } },
  [machineIdOf('IFRS_Sec03_Arbiter')]: { id: machineIdOf('IFRS_Sec03_Arbiter'), metadata: { interconnections: [] } }
};

describe('successorOf', () => {
  it('follows the template’s own handoff for the frame’s asset type', () => {
    const t = TEMPLATES[machineIdOf('IFRS_Sec01_Verifier')];
    expect(machineIdOf('IFRS_Sec01_Verifier')).toBe('machine-ifrs-sec01-verifier');
    expect(successorOf(t, { assetType: 'COMPLIANCE-REVIEW' })).toBe('machine-ifrs-sec03-arbiter');
    expect(successorOf(t, { assetType: 'DISCLOSURE-CHECKLIST' })).toBe('machine-ifrs-sec09-checklist');
    expect(successorOf(t, { assetType: 'OTHER' })).toBeNull();
    expect(successorOf(t, {})).toBe('machine-ifrs-sec03-arbiter'); // first in declared order
  });
  it('is null for a template that hands off to nothing: the last step', () => {
    expect(successorOf(TEMPLATES[machineIdOf('IFRS_Sec03_Arbiter')], { assetType: 'COMPLIANCE-REVIEW' })).toBeNull();
    expect(successorOf({ id: 'machine-x' }, {})).toBeNull();
  });
});

// ── fakes ─────────────────────────────────────────────────────────────────────

interface FakeFrame extends FrameSummary { continuations: Continuation[]; observed: { approved: boolean }; returns: unknown[]; closed: boolean }

function world(opts: {
  maxActive?: number;
  agent?: (l: AgentLifecycle) => AgentDriver;
  agentRetries?: number;
  lanesHandler?: (fid: string, clone: Clone) => Promise<Reply>;
} = {}) {
  const calls: string[] = [];
  const frames = new Map<string, FakeFrame>();
  const lanes: { frameId: string; cloneId: string; engineId: string; generation: number }[] = [];
  let caps = 0;
  const issued = new Set<string>();
  const live = new Map<string, Clone>();
  let full = false;
  const generations: number[] = [];

  const lifecycle: Lifecycle & AgentLifecycle = {
    async openFrames() { return [...frames.values()].filter((f) => !f.closed).map((f) => ({ ...f, current: last(f.continuations)! })); },
    async liveLanes() { return lanes; },
    async resume(fid, kid, generation) {
      calls.push(`resume ${kid}`);
      const f = frames.get(fid)!; const c = last(f.continuations)!;
      if (c.continuationId !== kid || c.generation !== generation || c.status === 'resumed') return { status: 409, body: { outcome: 'refused' } };
      if (c.next.templateId === 'machine-gone') {
        c.status = 'superseded';
        f.continuations.push({ ...c, continuationId: `k${f.continuations.length}`, generation: generation + 1, status: 'captured', next: { engineId: 'cpp-1', templateId: 'machine-ifrs-sec01-verifier' } });
        return { status: 200, body: { outcome: 'escape', reason: 'engine cpp-1 does not carry machine-gone' } };
      }
      c.status = 'resumed'; issued.add(kid);
      caps += 1;
      return { status: 200, body: { outcome: 'resume', next: c.next, capability: `cap-${caps}`, continuation: { scopes: ['frame:read', 'frame:return', 'pod:read'] } } };
    },
    async capability(fid, kid) {
      calls.push(`capability ${kid}`);
      if (issued.has(kid)) return { status: 409, body: { capability: '', scopes: [] } };
      issued.add(kid); caps += 1;
      return { status: 200, body: { capability: `cap-${caps}`, scopes: ['frame:read', 'frame:return', 'pod:read'] } };
    },
    async lanes(fid, clone) {
      calls.push(`lanes ${clone.cloneId}`);
      if (opts.lanesHandler) return opts.lanesHandler(fid, clone);
      lanes.push({ frameId: fid, cloneId: clone.cloneId, engineId: clone.engineInstance, generation: clone.generation });
      return { status: 201, body: {} };
    },
    async freeLanes(fid, cloneId, g) {
      calls.push(`free ${cloneId} g${g}`);
      const i = lanes.findIndex((l) => l.cloneId === cloneId); if (i >= 0) lanes.splice(i, 1);
      return { status: 200, body: {} };
    },
    async capture(fid, body: any) {
      const f = frames.get(fid)!; const c = last(f.continuations)!;
      calls.push(`capture ${body.next.templateId}${body.park ? ' parked' : ''}`);
      f.continuations.push({ continuationId: `k${f.continuations.length}`, status: body.park ? 'parked' : 'captured', generation: c.generation + 1,
        next: body.next, resumableBy: body.resumableBy ?? { role: 'engine' } });
      return { status: 201, body: {} };
    },
    async close(fid) { calls.push('close'); frames.get(fid)!.closed = true; return { status: 200, body: {} }; },
    async fail(fid, kid, reason, attempts) {
      const f = frames.get(fid)!; const c = last(f.continuations)!;
      calls.push(`fail ${kid} after ${attempts}`);
      if (c.continuationId !== kid || c.status !== 'resumed') return { status: 409, body: { error: `continuation is ${c.status}` } };
      c.status = 'failed';
      f.continuations.push({ continuationId: `k${f.continuations.length}`, status: 'parked', generation: c.generation + 1, next: c.next,
        resumableBy: { role: 'author' }, reason } as Continuation);
      return { status: 201, body: { outcome: 'failed' } };
    },
    async frame(fid) { const f = frames.get(fid)!; return { documents: [{ uri: 'https://pod/a.html', sha256: 'x', revision: 'r1' }], action: 'prepare', observed: f.observed }; },
    async readDocument() { return Buffer.from('doc'); },
    async writeReturn(fid, _cap, value) { frames.get(fid)!.returns.push(value); }
  };
  const engines: Engines = {
    async clone(engineId, templateId, asset, envelope) {
      const cloneId = `${templateId}.${engineId}.${envelope}`;
      const held = live.get(cloneId);
      if (held) return { status: 200, body: held };
      if (full || live.size >= (opts.maxActive ?? 8)) return { status: 409, body: { error: 'template is at clone.maxActive' } as never };
      const block = [...Array(1024).keys()].find((k) => ![...live.values()].some((c) => c.block.index === k))!;
      const c: Clone = { cloneId, machineId: templateId, engineInstance: engineId, envelopeId: envelope, assetId: asset, generation: generations[block] ?? 0,
        block: { index: block }, input: { offset: 20480 + 64 * block, length: 8 } };
      live.set(cloneId, c); calls.push(`clone ${cloneId}`);
      return { status: 201, body: c };
    },
    async recycle(_e, cloneId, g) {
      calls.push(`recycle ${cloneId} g${g}`);
      const c = live.get(cloneId)!; live.delete(cloneId); generations[c.block.index] = (generations[c.block.index] ?? 0) + 1;
      return { status: 200, body: {} };
    },
    async machine(_e, id) { return TEMPLATES[id] ?? { id, metadata: {} }; }
  };
  const add = (frameId: string, templateId = machineIdOf('IFRS_Sec01_Verifier')) => {
    const f: FakeFrame = { frameId, status: 'open', case: { delimiter: 'ifrs-approval-case', assetType: 'COMPLIANCE-REVIEW' }, current: undefined as never,
      continuations: [{ continuationId: 'k0', status: 'captured', generation: 1, next: { engineId: 'cpp-1', templateId }, resumableBy: { role: 'engine' } }],
      observed: { approved: false }, returns: [], closed: false };
    frames.set(frameId, f); return f;
  };
  const approve = (frameId: string) => {
    const f = frames.get(frameId)!; const c = last(f.continuations)!;
    c.status = 'resumed'; f.observed.approved = true;
  };
  const slept: number[] = [];
  const controller = new InstantiationController({ lifecycle, engines, agent: opts.agent ? opts.agent(lifecycle) : new SimulatedAgent(lifecycle),
    agentRetries: opts.agentRetries, sleep: async (ms) => { slept.push(ms); } });
  return { calls, frames, lanes, live, controller, add, approve, slept, setFull: (v: boolean) => { full = v; } };
}

describe('InstantiationController', () => {
  it('runs the IFRS chain: prepare → parked for review → approved step → last step closes the frame', async () => {
    const w = world();
    const f = w.add('frame-aaaaaaaa-1');
    await w.controller.tick();
    // Prepare: probe clone, resume, the same clone (same envelope), lanes, agent, epilogue.
    const env1 = envelopeOf(f.frameId, 1);
    const clone1 = `machine-ifrs-sec01-verifier.cpp-1.${env1}`;
    expect(w.calls).toEqual([
      `clone ${clone1}`, 'resume k0', `lanes ${clone1}`,
      `recycle ${clone1} g0`, `free ${clone1} g0`,
      'capture machine-ifrs-sec03-arbiter parked'
    ]);
    expect(f.returns).toHaveLength(1);
    expect((f.returns[0] as any).documents[0]).toMatchObject({ uri: 'https://pod/a.html', bytes: 3 });
    // Parked: nothing runs until a reviewer acts.
    w.calls.length = 0;
    await w.controller.tick();
    expect(w.calls).toEqual([]);
    // The reviewer approves (in the lifecycle). The approved step runs with the
    // capability the lifecycle issues for it, then the arbiter hands off to
    // nothing: termination closes the frame.
    w.approve(f.frameId);
    await w.controller.tick();
    const clone2 = `machine-ifrs-sec03-arbiter.cpp-1.${envelopeOf(f.frameId, 2)}`;
    expect(w.calls).toEqual([`clone ${clone2}`, 'capability k1', `lanes ${clone2}`, `recycle ${clone2} g1`, `free ${clone2} g1`, 'close']);
    expect(f.closed).toBe(true);
    expect(w.live.size).toBe(0);
    expect(w.lanes).toHaveLength(0);
    expect(w.controller.counts.done).toBe(2);
  });

  it('a full pool queues the step first in, first out, and spends no resume or capability', async () => {
    const w = world();
    const a = w.add('frame-aaaaaaaa-a');
    const b = w.add('frame-bbbbbbbb-b');
    w.setFull(true);
    await w.controller.tick();
    expect(w.controller.queued.map((j) => j.frameId)).toEqual([a.frameId, b.frameId]);
    expect(w.calls.filter((c) => c.startsWith('resume') || c.startsWith('capability'))).toEqual([]);
    expect(w.controller.counts.full).toBe(1);
    w.setFull(false);
    await w.controller.drain();
    expect(w.controller.queued).toHaveLength(0);
    const resumed = w.calls.filter((c) => c.startsWith('resume'));
    expect(resumed).toEqual(['resume k0', 'resume k0']);
    expect(w.calls.findIndex((c) => c.includes(a.frameId.slice(6, 14)))).toBeLessThan(w.calls.findIndex((c) => c.includes(b.frameId.slice(6, 14))));
  });

  it('a person-resumed step waiting on a full pool keeps its one-shot capability', async () => {
    const w = world();
    const f = w.add('frame-cccccccc-c');
    await w.controller.tick(); // runs prepare, parks
    w.approve(f.frameId);
    w.setFull(true);
    w.calls.length = 0;
    await w.controller.tick();
    expect(w.calls.filter((c) => c.startsWith('capability'))).toEqual([]);
    w.setFull(false);
    await w.controller.drain();
    expect(w.calls.filter((c) => c.startsWith('capability'))).toEqual(['capability k1']);
    expect(f.closed).toBe(true);
  });

  it('an escape is recorded and its probe clone recycled; the escape continuation runs next', async () => {
    const w = world();
    const f = w.add('frame-dddddddd-d', 'machine-gone');
    await w.controller.tick();
    expect(w.controller.history[0]).toMatchObject({ outcome: 'escaped', detail: 'engine cpp-1 does not carry machine-gone' });
    expect(w.live.size).toBe(0);
    await w.controller.tick();
    expect(last(f.continuations)?.status).toBe('parked');
  });

  // RealityEngine_Manager#346: a failed agent turn recycled the clone and left the frame open and silent.
  const flaky = (failures: number) => (l: AgentLifecycle): AgentDriver => {
    const inner = new SimulatedAgent(l);
    let n = 0;
    return { name: 'flaky', async dispatch(step) {
      n += 1;
      if (n <= failures) throw new Error('FailoverError: ollama/m ended without a visible assistant reply');
      return inner.dispatch(step);
    } };
  };

  it('retries a failed agent turn in its step, with the same clone and a doubling backoff', async () => {
    const w = world({ agent: flaky(2) });
    const f = w.add('frame-eeeeeeee-e');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(f.frameId, 1)}`;
    expect(w.slept).toEqual([5000, 10000]);
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`, `free ${clone} g0`, 'capture machine-ifrs-sec03-arbiter parked']);
    expect(w.controller.counts).toMatchObject({ done: 1, failed: 0, retried: 2 });
    expect(w.controller.status().retries).toHaveLength(2);
  });

  it('when the retries are spent the step fails visibly: the frame parks for its author with the reason', async () => {
    const w = world({ agent: flaky(99) });
    const f = w.add('frame-ffffffff-f');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(f.frameId, 1)}`;
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`, `free ${clone} g0`, 'fail k0 after 3']);
    expect(w.live.size).toBe(0);
    expect(w.lanes).toHaveLength(0);
    const parked = last(f.continuations) as Continuation & { reason: string };
    expect(parked).toMatchObject({ status: 'parked', resumableBy: { role: 'author' }, next: { templateId: 'machine-ifrs-sec01-verifier' } });
    expect(parked.reason).toMatch(/agent flaky: FailoverError: .* without a visible assistant reply/);
    expect(last(w.controller.history)).toMatchObject({ outcome: 'failed' });
    expect(last(w.controller.history)!.detail).toMatch(/\(after 3 attempt\(s\)\); parked for the author$/);
    // Parked for a person: the engine side does not pick it up again.
    w.calls.length = 0;
    await w.controller.tick();
    expect(w.calls).toEqual([]);
  });

  it('INSTANTIATION_AGENT_RETRIES=0 fails the step on the first failed turn', async () => {
    const w = world({ agent: flaky(1), agentRetries: 0 });
    w.add('frame-99999999-9');
    await w.controller.tick();
    expect(w.slept).toEqual([]);
    expect(last(w.calls)).toBe('fail k0 after 1');
  });

  // localAssetStorageStack#84: a 5xx or transport failure from lane allocation
  // must recycle the clone and leave the frame in a visible parked state,
  // never resumed and silent.
  it('a 5xx from lane allocation without a lifecycle transition recycles the clone and reports step failure', async () => {
    const w = world({
      lanesHandler: async () => ({ status: 500, body: { error: 'internal error' } })
    });
    const f = w.add('frame-11111111-1');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(f.frameId, 1)}`;
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`, 'fail k0 after 1']);
    expect(w.live.size).toBe(0);
    expect(w.lanes).toHaveLength(0);
    const parked = last(f.continuations) as Continuation & { reason: string };
    expect(parked).toMatchObject({ status: 'parked', resumableBy: { role: 'author' } });
    expect(parked.reason).toMatch(/lanes for .*: 500 internal error/);
    expect(last(w.controller.history)).toMatchObject({ outcome: 'failed' });
    // Parked for the author: the engine side does not loop on it.
    w.calls.length = 0;
    await w.controller.tick();
    expect(w.calls).toEqual([]);
  });

  it('a 503 from lane allocation that already failed the continuation recycles the clone without double-failing', async () => {
    let fRef: FakeFrame;
    const w = world({
      lanesHandler: async () => {
        const c = last(fRef.continuations)!;
        c.status = 'failed';
        fRef.continuations.push({
          continuationId: 'k1', status: 'parked', generation: c.generation + 1,
          next: c.next, resumableBy: { role: 'author' }
        });
        return { status: 503, body: { outcome: 'failed', failed: 'k0', error: 'engine link: timed out' } };
      }
    });
    fRef = w.add('frame-22222222-2');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(fRef.frameId, 1)}`;
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`]);
    expect(w.live.size).toBe(0);
    expect(last(fRef.continuations)).toMatchObject({ continuationId: 'k1', status: 'parked', resumableBy: { role: 'author' } });
    expect(last(w.controller.history)).toMatchObject({ outcome: 'failed' });
    expect(last(w.controller.history)!.detail).toMatch(/engine link: timed out; parked for the author$/);
  });

  it('a transport error during lane allocation still recycles the clone and parks the frame for the author', async () => {
    const w = world({
      lanesHandler: async () => { throw new Error('socket hang up'); }
    });
    const f = w.add('frame-33333333-3');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(f.frameId, 1)}`;
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`, 'fail k0 after 1']);
    expect(w.live.size).toBe(0);
    const parked = last(f.continuations) as Continuation & { reason: string };
    expect(parked).toMatchObject({ status: 'parked', resumableBy: { role: 'author' } });
    expect(parked.reason).toMatch(/lanes for .*: socket hang up/);
  });

  it('a 409 from lane allocation recycles the clone and throws without calling lifecycle.fail', async () => {
    const w = world({
      lanesHandler: async () => ({ status: 409, body: { error: 'this clone already holds lanes' } })
    });
    const f = w.add('frame-44444444-4');
    await w.controller.tick();
    const clone = `machine-ifrs-sec01-verifier.cpp-1.${envelopeOf(f.frameId, 1)}`;
    expect(w.calls).toEqual([`clone ${clone}`, 'resume k0', `lanes ${clone}`, `recycle ${clone} g0`]);
    expect(w.calls.filter((c) => c.startsWith('fail'))).toEqual([]);
    expect(w.live.size).toBe(0);
    expect(last(f.continuations)).toMatchObject({ continuationId: 'k0', status: 'resumed', resumableBy: { role: 'engine' } });
    expect(last(w.controller.history)).toMatchObject({ outcome: 'failed' });
    expect(last(w.controller.history)!.detail).toMatch(/409 .*this clone already holds lanes/);
  });

  it('reports pool use and queue depth for the dashboard', async () => {
    const w = world();
    w.add('frame-eeeeeeee-e');
    w.setFull(true);
    await w.controller.tick();
    const s = w.controller.status();
    expect(s.queue).toHaveLength(1);
    expect(s.counts.full).toBe(1);
  });
});

describe('metricsText', () => {
  it('counts every clone in an engine band, not only the ones a workflow step holds', async () => {
    const answers: Record<string, unknown> = {
      'https://cpp:1/api/engine/clones': { status: 200, data: { clones: [{ machineId: 'machine-a' }, { machineId: 'machine-a' }, { machineId: 'machine-b' }] } },
      'https://lsp:1/api/engine/clones': { status: 200, data: { clones: [] } }
    };
    const client = { get: async (url: string) => { if (!answers[url]) throw new Error('ECONNREFUSED'); return answers[url]; } } as never;
    const bands = await engineBands(() => [
      { id: 'cpp-1', re_url: 'https://cpp:1' }, { id: 'lsp-1', re_url: 'https://lsp:1' },
      { id: 'scala-1', re_url: 'https://scala:1' }, { id: 'old-1', re_url: 'https://old:1', status: 'stopped' }
    ], client);
    expect(Object.keys(bands).sort()).toEqual(['cpp-1', 'lsp-1', 'scala-1']);
    const text = metricsText(null, bands);
    expect(text).toContain('re_instantiation_live_clones{engine="cpp-1",template="machine-a"} 2');
    expect(text).toContain('re_instantiation_live_clones{engine="cpp-1",template="machine-b"} 1');
    expect(text).toContain(`re_instantiation_pool_use{engine="cpp-1"} ${(3 / 1024).toFixed(6)}`);
    // An empty band is a zero, not a missing series; one that did not answer is not read.
    expect(text).toContain('re_instantiation_pool_use{engine="lsp-1"} 0.000000');
    expect(text).toContain('re_instantiation_band_read{engine="scala-1"} 0');
    expect(text).not.toContain('re_instantiation_pool_use{engine="scala-1"}');
    // Without the component there is no queue or step series.
    expect(text).not.toContain('re_instantiation_queue_depth');
  });
});
