import { describe, expect, it } from 'vitest';
import { UniversePanel, activeByMachine, categoryOf, machineRow, roleOf, sparse, type Http, type Instance } from '../universe/panel.js';

const machine = (id: string, category: string, inOff: number) => ({
  id, name: id.toUpperCase(), metadata: { category }, sequenceCount: 2, totalEvents: 5,
  perceptualMapping: { input: { offset: inOff, length: 4 }, output: { offset: inOff + 4, length: 2 } },
});

function stub(byHost: Record<string, Record<string, any>>, calls: string[] = []): Http {
  return {
    get: async url => {
      calls.push(url);
      const m = url.match(/^https:\/\/([^/]+)(\/.*)$/)!;
      const d = byHost[m[1]]?.[m[2]];
      return d === undefined ? { status: 404, data: { error: 'nope' } } : { status: 200, data: d };
    },
  };
}

const instances: Instance[] = [
  { id: 'cpp-1', runtime: 'cpp', re_url: 'https://cre', pe_url: 'https://cpe', status: 'running' },
  { id: 'go-1', runtime: 'go', re_url: 'https://gre', pe_url: 'https://gpe', status: 'running', role: 'follower' },
  { id: 'rust-1', runtime: 'rust', re_url: 'https://rre', status: 'stopped' },
];

const universe = {
  cre: {
    '/api/machines': { machines: [machine('a', 'energy', 0), machine('b', 'health', 8)] },
    '/api/engine/active': { activeEvents: [
      { machineId: 'a', sequenceId: 's', vector: { id: 'e1', wasJustMatched: true, isInitial: true } },
      { machineId: 'a', sequenceId: 's', vector: { id: 'e2' } },
    ] },
    '/api/engine/clock': { instance: 'u1', lamport: 9, commit: 3, step: 1, extra: 'x' },
    '/api/engine/isre-history': { history: Array.from({ length: 30 }, (_, i) => ({ step: i })) },
  },
  cpe: { '/api/state': { globalStep: 4, perceptionDimension: 6, assembledVector: [0, 1, 0, 0.5, 0, { value: 2 }], sources: [
    { id: 's1', name: 'S1', type: 'test', active: true, machineId: 'a', region: { offset: 0, length: 4 } }] } },
  gre: { '/api/machines': [machine('a', 'energy', 0)], '/api/engine/clock': { lamport: 1 } },
};

describe('the pieces', () => {
  it('reads the role, defaulting by runtime', () => {
    expect(roleOf(instances[0])).toBe('voter');
    expect(roleOf({ ...instances[2] })).toBe('follower');
  });
  it('categorises by domain, then category', () => {
    expect(categoryOf({ metadata: { domain: 'd', category: 'c' } })).toBe('d');
    expect(categoryOf({})).toBe('uncategorised');
  });
  it('keeps the set cells and counts them exactly', () => {
    expect(sparse([0, 3, 0, { value: 1 }, 'x'])).toEqual({ set: 2, cells: [[1, 3], [3, 1]], truncated: false });
    expect(sparse([1, 1, 1], 2)).toEqual({ set: 3, cells: [[0, 1], [1, 1]], truncated: true });
    expect(sparse(undefined).set).toBe(0);
  });
  it('counts active and just-matched events per machine', () => {
    const counts = activeByMachine(universe.cre['/api/engine/active'].activeEvents);
    expect(counts.get('a')).toEqual({ active: 2, matched: 1 });
    expect(machineRow(machine('a', 'energy', 0), counts)).toMatchObject({ input: { offset: 0, length: 4 }, activeEvents: 2, justMatched: 1, sequences: 2 });
  });
});

describe('the universe', () => {
  it('summarises every instance and does not call one that is not running', async () => {
    const calls: string[] = [];
    const s = await new UniversePanel(stub(universe, calls), () => instances).summary();
    const [cpp, go, rust] = s.instances;
    expect(cpp).toMatchObject({ role: 'voter', machines: { count: 2, byCategory: { energy: 1, health: 1 } },
      re: { activeEvents: 2, justMatched: 1, clock: { lamport: 9, step: 1 } },
      pe: { globalStep: 4, dimension: 6, cellsSet: 3, sources: 1 }, errors: [] });
    expect((cpp.re as any).clock.extra).toBeUndefined();
    // A partial answer stays partial: what failed is named, the rest is shown.
    expect(go).toMatchObject({ role: 'follower', machines: { count: 1 }, pe: null });
    expect(go.errors.join(' ')).toMatch(/engine\/active answered 404/);
    expect(rust).toMatchObject({ status: 'stopped', machines: null });
    expect(calls.some(c => c.startsWith('https://rre'))).toBe(false);
  });

  it('lists one instance\'s machines with their active events', async () => {
    const m = await new UniversePanel(stub(universe), () => instances).machinesOf('cpp-1');
    expect(m.machines.map(x => [x.id, x.activeEvents])).toEqual([['a', 2], ['b', 0]]);
  });

  it('reads one instance\'s input space and reality events', async () => {
    const p = await new UniversePanel(stub(universe), () => instances).perceptionOf('cpp-1');
    expect(p.pe).toMatchObject({ set: 3, cells: [[1, 1], [3, 0.5], [5, 2]], dimension: 6, sources: [{ id: 's1', region: { offset: 0, length: 4 } }] });
    expect(p.re.activeEvents[0]).toEqual({ machineId: 'a', sequenceId: 's', eventId: 'e1', isInitial: true, justMatched: true });
    expect(p.re.isreHistory).toHaveLength(25);
    expect(p.re.isreHistoryTotal).toBe(30);
  });

  it('answers 404 for an instance the registry does not hold', async () => {
    await expect(new UniversePanel(stub(universe), () => instances).machinesOf('nope')).rejects.toMatchObject({ status: 404 });
  });
});
