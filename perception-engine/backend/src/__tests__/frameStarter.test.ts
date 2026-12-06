// The frame starter (RealityEngine_CI#972 C4), against a fake RE and lifecycle.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FrameStarter, StarterRefusal, frameKey, type StarterHttp } from '../frameStarter.js';

const UUID = '0190aaaa-0000-7000-8000-000000000001';
let calls: Array<{ url: string; body: any; key?: string }>;
const env = { ...process.env };

function fake(): StarterHttp {
  let frames = 0;
  return {
    get: async (url) => url.endsWith('/api/engine/clock') ? { instance: UUID } : { id: 'm-1' },
    post: async (url, body, key) => {
      calls.push({ url, body, key });
      if (url.endsWith('/klines/frames')) return { status: 201, data: { frameId: `frame-${++frames}` } };
      if (url.endsWith('/firings')) return { status: 201, data: { revision: 'r', frame: { firings: 1 } } };
      if (url.endsWith('/resume')) return { status: 200, data: { outcome: 'resumed' } };
      if (url.endsWith('/close')) return { status: 200, data: { outcome: 'completed' } };
      return { status: 404, data: {} };
    },
  };
}

const opened = { id: `${UUID}:7`, focal: { machine: 'M', sequence: 's1' }, open: { step: 3, reason: 'departure' },
  chain: [], continues: null, fedBy: [] };
const step = (n: number, extra: any) => ({ stepNumber: n, corpus: { fingerprint: 'fp' }, mergeBatch: [],
  klines: { opened: [], closed: [], sustainEnded: [] }, ...extra });

describe('FrameStarter', () => {
  beforeEach(() => {
    calls = [];
    const dir = mkdtempSync(join(tmpdir(), 'starter-'));
    mkdirSync(join(dir, 'RealityEngine_CI'));
    writeFileSync(join(dir, 'RealityEngine_CI', `lifecycle-starter-${UUID}.token`), 'sole\n');
    writeFileSync(join(dir, 'RealityEngine_CI', 'lifecycle-starter.url'), 'https://lifecycle.test/\n');
    process.env['RE_SECRETS_DIR'] = dir;
    delete process.env['LIFECYCLE_URL'];
    delete process.env['PE_SANDBOX'];
  });
  afterEach(() => { process.env = { ...env }; });

  it('refuses what it cannot do and changes nothing', async () => {
    const s = new FrameStarter('https://re.test', fake());
    await expect(s.set('on', undefined)).rejects.toMatchObject({ status: 400 });
    await expect(s.set('oracle', undefined)).rejects.toThrow('frameStarter oracle requires its key');
    await expect(s.set('delegate', undefined)).rejects.toThrow('a delegate needs frameOracle');
    process.env['PE_SANDBOX'] = '1';
    await expect(s.set('self', undefined)).rejects.toBeInstanceOf(StarterRefusal);
    expect(s.role).toBe('off');
  });

  it('opens, fires once, resumes k0 and closes, with its sole-use key and the address from the file', async () => {
    const s = new FrameStarter('https://re.test', fake());
    await s.set('self', undefined);
    s.setSelect([{ machine: 'M' }]);
    const op = { machineName: 'M', governance: { contract: 'x' }, klines: [opened.id] };
    s.enqueue(step(3, { klines: { opened: [opened], closed: [], sustainEnded: [] } }));
    s.enqueue(step(4, { mergeBatch: [op] }));
    s.enqueue(step(5, { klines: { opened: [], closed: [{ id: opened.id, outcome: 'completed', reason: null,
      close: { step: 5 }, difference: null, subsumedBy: null }], sustainEnded: [] } }));
    await s.drained();
    expect(calls.map(c => c.url.replace('https://lifecycle.test', ''))).toEqual([
      '/klines/frames', '/klines/frames/frame-1/firings', '/frames/frame-1/continuations/k0/resume', '/klines/frames/frame-1/close']);
    expect(calls.every(c => c.key === 'sole')).toBe(true);
    expect(calls[0]!.body).toMatchObject({ key: frameKey('fp', 'M', 's1', 3, 'departure'),
      kline: { id: opened.id, instance: UUID, focal: { machine: 'M', machineId: 'm-1', sequence: 's1' } } });
    expect(s.started()).toMatchObject({ role: 'self', started: 1, resumed: 1, closed: 1, errors: 0 });
  });

  it('answers a delegate as pending until its own step opens the key (oracle)', async () => {
    const dir = process.env['RE_SECRETS_DIR']!;
    writeFileSync(join(dir, 'RealityEngine_CI', 'lifecycle-starter-shared.token'), 'shared\n');
    const s = new FrameStarter('https://re.test', fake());
    expect((await s.request({ event: 'opened', key: 'k' })).status).toBe(409);
    await s.set('oracle', undefined);
    s.setSelect([{ machine: 'M', sequence: 's1' }]);
    expect((await s.request({ event: 'opened', key: 'x', machine: 'Other', sequence: 'q' })).body.verdict).toBe('untracked');
    const fk = frameKey('fp', 'M', 's1', 3, 'departure');
    expect((await s.request({ event: 'opened', key: fk, kline: 'x:1', instance: 'other' })).body.verdict).toBe('pending');
    s.enqueue(step(3, { klines: { opened: [opened], closed: [], sustainEnded: [] } }));
    await s.drained();
    expect(calls.some(c => c.url.endsWith('/frames/frame-1/concurrences') && c.key === 'shared')).toBe(true);
    expect(s.started().pending).toBe(0);
  });

  it('frames nothing until selected, and a malformed selection changes nothing', async () => {
    const s = new FrameStarter('https://re.test', fake());
    await s.set('self', undefined);
    s.enqueue(step(3, { klines: { opened: [opened], closed: [], sustainEnded: [] } }));
    await s.drained();
    expect(calls).toEqual([]);
    expect(() => s.setSelect([{ sequence: 'x' }])).toThrow(StarterRefusal);
    expect(s.select).toEqual([]);
  });

  it('follows an open frame to its close after the starter is switched off', async () => {
    const s = new FrameStarter('https://re.test', fake());
    await s.set('self', undefined);
    s.setSelect([{ machine: 'M' }]);
    s.enqueue(step(3, { klines: { opened: [opened], closed: [], sustainEnded: [] } }));
    await s.set('off', undefined);
    s.enqueue(step(4, { klines: { opened: [], closed: [{ id: opened.id, outcome: 'abandoned', reason: null,
      close: { step: 4 }, difference: null, subsumedBy: null }], sustainEnded: [] } }));
    await s.drained();
    expect(calls.map(c => c.url.replace('https://lifecycle.test', ''))).toEqual(['/klines/frames', '/klines/frames/frame-1/close']);
    expect(calls[1]!.key).toBe('sole');
    expect(s.started()).toMatchObject({ role: 'off', started: 1, closed: 1, queued: 0, open: 0 });
  });
});
