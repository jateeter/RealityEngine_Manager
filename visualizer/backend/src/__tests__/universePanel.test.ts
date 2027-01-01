import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { describe, expect, it } from 'vitest';
import { mountUniversePanel } from '../universe/http.js';
import { UniversePanel, type UniverseHttp, type UniverseRegistryInstance } from '../universe/panel.js';

const REGISTRY: UniverseRegistryInstance[] = [
  {
    id: 'cpp-1',
    runtime: 'cpp',
    role: 'voter',
    status: 'running',
    instance_uuid: '019a0000-0000-7000-8000-000000000001',
    re_url: 'https://cpp-1.re.invalid:5301',
    pe_url: 'https://cpp-1.pe.invalid:5300',
  },
  {
    id: 'rust-1',
    runtime: 'rust',
    role: 'voter',
    status: 'running',
    instance_uuid: '019a0000-0000-7000-8000-000000000002',
    re_url: 'https://rust-1.re.invalid:5801',
    pe_url: 'https://rust-1.pe.invalid:5800',
  },
  {
    id: 'ts-1',
    runtime: 'ts',
    role: 'follower',
    status: 'stopped',
    re_url: 'https://ts-1.re.invalid:5901',
    pe_url: 'https://ts-1.pe.invalid:5900',
  },
];

function stubHttp(responses: Record<string, { status: number; data: any } | Error>) {
  const calls: string[] = [];
  const client: UniverseHttp = {
    get: async (url: string) => {
      calls.push(url);
      const hit = responses[url];
      if (hit instanceof Error) throw hit;
      return hit ?? { status: 404, data: { error: 'not found' } };
    },
  };
  return { client, calls };
}

describe('UniversePanel (RealityEngine_Manager#393)', () => {
  it('aggregates voters, followers, clocks, category counts, PE state (globalStep), active/justMatched vectors, and partial errors', async () => {
    // Wire shapes match SURFACE_SPEC & Go/C++/Rust/LSP/Scala handlers verbatim:
    //   GET /api/engine/clock -> { instance, lamport, commit, step, headers }
    //   GET /api/machines     -> [{ id, name, metadata, perceptualMapping, ... }]
    //   GET /api/engine/active -> { activeEvents: [{ machineId, sequenceId, vector: { id, isActive, wasJustMatched, ... } }] }
    //   PE GET /api/state     -> { sources, assembledVector, globalStep, auto, lastPush, matchAlgorithm, perceptionDimension }
    const { client, calls } = stubHttp({
      'https://cpp-1.re.invalid:5301/api/engine/clock': {
        status: 200,
        data: { instance: '019a0000-0000-7000-8000-000000000001', lamport: 42, commit: 42, step: 18, headers: [] },
      },
      'https://cpp-1.re.invalid:5301/api/machines': {
        status: 200,
        data: [
          { id: 'm1', name: 'Alpha', metadata: { category: 'energy', domain: 'energy' }, perceptualMapping: { input: { offset: 0, length: 4 }, output: { offset: 0, length: 2 } } },
          { id: 'm2', name: 'Beta', metadata: { category: 'energy', domain: 'energy' }, perceptualMapping: { input: { offset: 4, length: 2 }, output: { offset: 2, length: 2 } } },
          { id: 'm3', name: 'Gamma', metadata: { category: 'health', domain: 'health' }, perceptualMapping: { input: { offset: 8, length: 2 }, output: { offset: 4, length: 2 } } },
        ],
      },
      'https://cpp-1.re.invalid:5301/api/engine/active': {
        status: 200,
        data: {
          activeEvents: [
            { machineId: 'm1', sequenceId: 'seq-1', vector: { id: 'e1', isActive: true, wasJustMatched: false } },
            { machineId: 'm1', sequenceId: 'seq-1', vector: { id: 'e2', isActive: true, wasJustMatched: true } },
          ],
        },
      },
      'https://cpp-1.pe.invalid:5300/api/state': {
        status: 200,
        data: {
          globalStep: 19,
          perceptionDimension: 8,
          assembledVector: [0, 1, 0, 0.5, 0, 0, 0, 0],
          auto: { running: false, intervalMs: 1000 },
          lastPush: null,
          matchAlgorithm: 'gte',
          sources: [{ id: 's1', name: 'GridSensor', type: 'sensor', active: true, region: { offset: 0, length: 4 } }],
        },
      },
      // rust-1 RE works, PE is unreachable -> degrades cleanly per-instance
      'https://rust-1.re.invalid:5801/api/engine/clock': {
        status: 200,
        data: { instance: '019a0000-0000-7000-8000-000000000002', lamport: 42, commit: 42, step: -1, headers: [] },
      },
      'https://rust-1.re.invalid:5801/api/machines': { status: 200, data: [] },
      'https://rust-1.re.invalid:5801/api/engine/active': { status: 200, data: { activeEvents: [] } },
      'https://rust-1.pe.invalid:5800/api/state': new Error('ECONNREFUSED'),
    });

    const panel = new UniversePanel(client, () => REGISTRY, () => '2026-12-31T00:00:00Z');
    const res = await panel.overview();

    expect(res.readOnly).toBe(true);
    expect(res.instanceCount).toBe(3);
    expect(res.runningCount).toBe(2);

    const cpp = res.instances.find((i) => i.id === 'cpp-1')!;
    expect(cpp.role).toBe('voter');
    expect(cpp.reClock).toBe(42);
    expect(cpp.machineCount).toBe(3);
    expect(cpp.machinesByCategory).toEqual({ energy: 2, health: 1 });
    expect(cpp.activeEventCount).toBe(2);
    expect(cpp.justMatchedCount).toBe(1);
    expect(cpp.peStep).toBe(19);
    expect(cpp.perceptionDimension).toBe(8);
    expect(cpp.inputCellsSet).toBe(2);
    expect(cpp.sourcesCount).toBe(1);
    expect(cpp.reError).toBeNull();
    expect(cpp.peError).toBeNull();

    const rust = res.instances.find((i) => i.id === 'rust-1')!;
    expect(rust.reClock).toBe(42);
    expect(rust.reError).toBeNull();
    expect(rust.peError).toContain('ECONNREFUSED');

    const ts = res.instances.find((i) => i.id === 'ts-1')!;
    expect(ts.role).toBe('follower');
    expect(ts.running).toBe(false);
    expect(ts.status).toBe('stopped');
    // Stopped instances are not probed
    expect(calls.some((u) => u.includes('ts-1'))).toBe(false);
  });

  it('reads /api/engine/isre-history from the latest 25-step window with sparse nonZero entries and surfaces route errors', async () => {
    const { client, calls } = stubHttp({
      'https://cpp-1.re.invalid:5301/api/engine/clock': {
        status: 200,
        data: { instance: '019a0000-0000-7000-8000-000000000001', lamport: 41, commit: 41, step: 40, headers: [] },
      },
      'https://cpp-1.re.invalid:5301/api/machines': {
        status: 200,
        data: [
          { id: 'm-b', name: 'Bravo', metadata: { category: 'energy', domain: 'energy' }, perceptualMapping: { input: { offset: 10, length: 4 }, output: { offset: 20, length: 2 } } },
          { id: 'm-a', name: 'Alpha', metadata: { category: 'ifrs', domain: 'ifrs' }, perceptualMapping: { input: { offset: 0, length: 6 }, output: { offset: 0, length: 3 } } },
        ],
      },
      'https://cpp-1.re.invalid:5301/api/engine/active': {
        status: 200,
        data: {
          activeEvents: [
            { machineId: 'm-a', sequenceId: 'seq-alpha', vector: { id: 'ev-1', isActive: true, wasJustMatched: false } },
            { machineId: 'm-a', sequenceId: 'seq-alpha', vector: { id: 'ev-2', isActive: true, wasJustMatched: true } },
          ],
        },
      },
      // Real SURFACE_SPEC route & sparse trajectory shape:
      // step=40 -> from=max(0, 40-24)=16, limit=25
      'https://cpp-1.re.invalid:5301/api/engine/isre-history?from=16&limit=25': {
        status: 200,
        data: {
          history: [
            { stepNumber: 39, length: 256, nonZero: [{ index: 0, value: 1 }] },
            { stepNumber: 40, length: 256, nonZero: [{ index: 0, value: 1 }, { index: 3, value: 0.5 }] },
          ],
        },
      },
      // rust-1 has step=-1 (before first step) and returns 500 on isre-history -> surfaces reError, no limit query param
      'https://rust-1.re.invalid:5801/api/engine/clock': {
        status: 200,
        data: { instance: '019a0000-0000-7000-8000-000000000002', lamport: 0, commit: 0, step: -1, headers: [] },
      },
      'https://rust-1.re.invalid:5801/api/machines': { status: 200, data: [] },
      'https://rust-1.re.invalid:5801/api/engine/active': { status: 200, data: { activeEvents: [] } },
      'https://rust-1.re.invalid:5801/api/engine/isre-history': { status: 500, data: { error: 'boom' } },
    });

    const panel = new UniversePanel(client, () => REGISTRY);
    const res = await panel.machines('cpp-1');
    expect(res.readOnly).toBe(true);
    expect(res.reError).toBeNull();
    expect(calls).toContain('https://cpp-1.re.invalid:5301/api/engine/isre-history?from=16&limit=25');
    expect(res.machines.map((m) => m.name)).toEqual(['Alpha', 'Bravo']);
    expect(res.machines[0].input).toEqual({ offset: 0, length: 6 });
    expect(res.machines[0].output).toEqual({ offset: 0, length: 3 });
    expect(res.machines[0].activeEvents).toEqual([
      { eventId: 'ev-1', sequenceId: 'seq-alpha' },
      { eventId: 'ev-2', sequenceId: 'seq-alpha' },
    ]);
    expect(res.machines[0].justMatchedEvents).toEqual([{ eventId: 'ev-2', sequenceId: 'seq-alpha' }]);
    expect(res.isreHistory).toEqual([
      { stepNumber: 39, length: 256, nonZero: [{ index: 0, value: 1 }], nonZeroCells: 1 },
      { stepNumber: 40, length: 256, nonZero: [{ index: 0, value: 1 }, { index: 3, value: 0.5 }], nonZeroCells: 2 },
    ]);

    const rustRes = await panel.machines('rust-1');
    expect(calls).toContain('https://rust-1.re.invalid:5801/api/engine/isre-history');
    expect(rustRes.isreHistory).toEqual([]);
    expect(rustRes.reError).toContain('RE ISRE history: HTTP 500');

    await expect(panel.machines('../bad')).rejects.toMatchObject({ status: 400 });
    await expect(panel.machines('missing-1')).rejects.toMatchObject({ status: 404 });
    await expect(panel.machines('ts-1')).rejects.toMatchObject({ status: 503 });
  });

  it('returns per-instance PE input space and sources, falling back to /api/sources if omitted from /api/state', async () => {
    const { client } = stubHttp({
      'https://cpp-1.pe.invalid:5300/api/state': {
        status: 200,
        data: { globalStep: 5, perceptionDimension: 4, assembledVector: [0, 0.75, 0, 1] },
      },
      'https://cpp-1.pe.invalid:5300/api/sources': {
        status: 200,
        data: { sources: [{ id: 'src-1', name: 'Meter', type: 'sensor', active: true, region: { offset: 1, length: 2 } }] },
      },
    });

    const panel = new UniversePanel(client, () => REGISTRY);
    const res = await panel.perception('cpp-1');
    expect(res.readOnly).toBe(true);
    expect(res.step).toBe(5);
    expect(res.assembledVector).toEqual([0, 0.75, 0, 1]);
    expect(res.nonZeroCells).toBe(2);
    expect(res.sources).toHaveLength(1);
    expect(res.sources[0].name).toBe('Meter');
    expect(res.sources[0].offset).toBe(1);
    expect(res.sources[0].length).toBe(2);
  });

  it('enforces strictly read-only HTTP routes (GET allowed; POST/PUT/PATCH/DELETE return 405 without touching engines)', async () => {
    const { client, calls } = stubHttp({
      'https://cpp-1.re.invalid:5301/api/engine/clock': { status: 200, data: { instance: 'u1', lamport: 1, commit: 1, step: -1, headers: [] } },
      'https://cpp-1.re.invalid:5301/api/machines': { status: 200, data: [] },
      'https://cpp-1.re.invalid:5301/api/engine/active': { status: 200, data: { activeEvents: [] } },
      'https://cpp-1.pe.invalid:5300/api/state': { status: 200, data: { globalStep: 0, perceptionDimension: 0, assembledVector: [], sources: [] } },
    });

    const app = express();
    mountUniversePanel(app, () => [REGISTRY[0]], client);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const req = (method: string, path: string) =>
      new Promise<{ status: number; allow?: string }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0, allow: res.headers.allow as string | undefined }));
        });
        r.on('error', reject);
        r.end();
      });

    try {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const path of ['/api/universe', '/api/universe/cpp-1/machines', '/api/universe/cpp-1/perception']) {
          const out = await req(method, path);
          expect(out.status).toBe(405);
          expect(out.allow).toBe('GET');
        }
      }
      expect(calls).toHaveLength(0);

      const ok = await req('GET', '/api/universe');
      expect(ok.status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('UniversePanel corpus reads are shared (#393 live run, 2027-01-01)', () => {
  // Each engine's GET /api/machines is the whole corpus (24 MB per engine at
  // 1605 machines). Fetched once per caller, a Universe view refresh pulled it
  // several times per engine and the small reads behind it timed out.
  const RE = 'https://cpp-1.re.invalid:5301';
  const one = [REGISTRY[0]];

  function deferredHttp() {
    const calls: string[] = [];
    const pending: Array<{ url: string; resolve: (v: { status: number; data: any }) => void; reject: (e: Error) => void }> = [];
    const client: UniverseHttp = {
      get: (url: string) => {
        calls.push(url);
        if (url.endsWith('/api/machines')) {
          return new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
        }
        return Promise.resolve({ status: 200, data: url.endsWith('/api/engine/clock') ? { step: 3, lamport: 9 } : {} });
      },
    };
    return { client, calls, pending };
  }
  const machinesCalls = (calls: string[]) => calls.filter((u) => u === `${RE}/api/machines`).length;
  const corpus = { status: 200, data: [{ id: 'm1', name: 'Alpha', metadata: { category: 'energy' } }] };

  it('concurrent overview and per-instance reads share one in-flight fetch per engine', async () => {
    const { client, calls, pending } = deferredHttp();
    const panel = new UniversePanel(client, () => one);
    const reads = [panel.overview(), panel.machines('cpp-1'), panel.machines('cpp-1')];
    await new Promise((r) => setTimeout(r, 0));
    expect(machinesCalls(calls)).toBe(1);
    pending[0].resolve(corpus);
    const [ov, m1, m2] = await Promise.all(reads) as [any, any, any];
    expect(ov.instances[0].machineCount).toBe(1);
    expect(m1.machineCount).toBe(1);
    expect(m2.machines.map((m: any) => m.name)).toEqual(['Alpha']);
  });

  it('reuses a fetched corpus within the TTL and refetches after it', async () => {
    let now = 1_000;
    const { client, calls, pending } = deferredHttp();
    const panel = new UniversePanel(client, () => one, undefined, 5_000, () => now);
    const first = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    pending[0].resolve(corpus);
    await first;
    now += 4_999;
    await panel.machines('cpp-1');
    expect(machinesCalls(calls)).toBe(1);
    now += 1;
    const third = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(machinesCalls(calls)).toBe(2);
    pending[1].resolve(corpus);
    await third;
  });

  it('does not reuse a failed fetch', async () => {
    const { client, calls, pending } = deferredHttp();
    const panel = new UniversePanel(client, () => one);
    const first = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    pending[0].reject(new Error('timeout of 10000ms exceeded'));
    expect((await first).reError).toContain('RE machines: timeout of 10000ms exceeded');
    const second = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(machinesCalls(calls)).toBe(2);
    pending[1].resolve(corpus);
    expect((await second).reError).toBeNull();
  });

  it('gives the corpus read its own 30 s timeout and leaves the small reads on the default', async () => {
    const seen: Array<[string, number | undefined]> = [];
    const client: UniverseHttp = {
      get: async (url, opts) => {
        seen.push([url.replace(RE, ''), opts?.timeoutMs]);
        return url.endsWith('/api/machines') ? corpus : { status: 200, data: {} };
      },
    };
    await new UniversePanel(client, () => one).machines('cpp-1');
    expect(seen.find(([u]) => u === '/api/machines')?.[1]).toBe(30_000);
    expect(seen.find(([u]) => u === '/api/engine/clock')?.[1]).toBeUndefined();
    expect(seen.find(([u]) => u === '/api/engine/active')?.[1]).toBeUndefined();
  });

  it('releases retired endpoints: registry replacements never accumulate corpora (Codex review of #502)', async () => {
    // Codex's regression: the one cpp-1 endpoint replaced eight times, the clock
    // advanced past the TTL each time, machines('cpp-1') after each update.
    let now = 1_000;
    let registry = [{ ...REGISTRY[0] }];
    const client: UniverseHttp = {
      get: async (url) => (url.endsWith('/api/machines') ? corpus : { status: 200, data: {} }),
    };
    const timers: Array<() => void> = [];
    const panel = new UniversePanel(client, () => registry, undefined, 5_000, () => now, (fn) => { timers.push(fn); });
    for (let i = 0; i < 8; i++) {
      registry = [{ ...REGISTRY[0], re_url: `https://cpp-1.re.invalid:${6000 + i}` }];
      expect((await panel.machines('cpp-1')).machineCount).toBe(1);
      expect(panel.machinesCacheSize).toBe(1);
      now += 6_000;
    }
    // And an idle panel drops the last one when its timer fires.
    timers.forEach((fn) => fn());
    expect(panel.machinesCacheSize).toBe(0);
  });

  it('the TTL timer leaves a newer entry for the same endpoint alone', async () => {
    let now = 1_000;
    const timers: Array<() => void> = [];
    const { client, pending } = deferredHttp();
    const panel = new UniversePanel(client, () => one, undefined, 5_000, () => now, (fn) => { timers.push(fn); });
    const first = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    pending[0].resolve(corpus);
    await first;
    panel.invalidateMachines();
    const second = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    timers[0](); // the first entry's timer, firing while the second is in flight
    expect(panel.machinesCacheSize).toBe(1);
    pending[1].resolve(corpus);
    await second;
  });

  it('invalidateMachines drops the reused corpus, as a machine-set change must', async () => {
    const { client, calls, pending } = deferredHttp();
    const panel = new UniversePanel(client, () => one);
    const first = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    pending[0].resolve(corpus);
    await first;
    panel.invalidateMachines();
    const second = panel.machines('cpp-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(machinesCalls(calls)).toBe(2);
    pending[1].resolve(corpus);
    await second;
  });
});
