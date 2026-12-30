import { describe, it, expect } from 'vitest';
import { InstanceStreams, type StreamViewer, type StreamTarget } from '../instanceStreams.js';

const viewer = () => ({ readyState: 1, frames: [] as any[], send(data: string) { this.frames.push(JSON.parse(data)); } });
function fixture() {
  let selected = 'cpp-1';
  const targets = new Map([['cpp-1', { id: 'cpp-1', re_url: 'https://cpp.invalid' }], ['lsp-1', { id: 'lsp-1', re_url: 'https://lsp.invalid' }]]);
  const opened: Array<{ target: StreamTarget; emit: (data: unknown) => void; stopped: boolean }> = [];
  const hub = new InstanceStreams(id => targets.get(id ?? selected) ?? null, (target, emit) => {
    const record = { target, emit, stopped: false }; opened.push(record); return () => { record.stopped = true; };
  });
  return { hub, targets, opened, select: (id: string) => { selected = id; hub.refresh(); } };
}
describe('per-instance live stream ownership', () => {
  it('shares one upstream per instance and refuses cross-talk', () => {
    const f = fixture(); const a = viewer(), b = viewer(), c = viewer();
    f.hub.attach(a, 'cpp-1'); f.hub.attach(b, 'lsp-1'); f.hub.attach(c, 'cpp-1');
    expect(f.opened).toHaveLength(2);
    f.opened[0].emit({ engineId: 'cpp-1' });
    expect(a.frames).toEqual([{ engineId: 'cpp-1' }]); expect(c.frames).toEqual(a.frames); expect(b.frames).toEqual([]);
    f.hub.detach(a); expect(f.opened[0].stopped).toBe(false);
    f.hub.detach(c); expect(f.opened[0].stopped).toBe(true); expect(f.hub.snapshot()).toEqual([{ id: 'lsp-1', viewers: 1 }]);
    f.hub.close(); expect(f.opened.every(x => x.stopped)).toBe(true);
  });
  it('only unbound viewers follow the legacy global default', () => {
    const f = fixture(); const bound = viewer(), legacy = viewer(); f.hub.attach(bound, 'cpp-1'); f.hub.attach(legacy, null);
    f.select('lsp-1'); expect(f.hub.snapshot()).toEqual([{ id: 'cpp-1', viewers: 1 }, { id: 'lsp-1', viewers: 1 }]);
    f.opened[1].emit({ engineId: 'lsp-1' }); expect(bound.frames).toEqual([]); expect(legacy.frames).toHaveLength(1);
    f.hub.close();
  });
  it('unknown/stopped/deregistered targets never borrow another engine', () => {
    const f = fixture(); const a = viewer(), b = viewer(); f.hub.attach(a, 'cpp-1'); f.hub.attach(b, 'lsp-1');
    f.targets.delete('cpp-1'); f.hub.refresh(); expect(f.opened[0].stopped).toBe(true);
    expect(a.frames[a.frames.length - 1]).toEqual({ type: 'engine-unavailable', engineId: 'cpp-1' });
    f.opened[0].emit({ engineId: 'cpp-1', stale: true }); f.opened[1].emit({ engineId: 'lsp-1' });
    expect(a.frames).toHaveLength(1); expect(b.frames).toHaveLength(1); f.hub.close();
  });
  it('URL replacements fence superseded callbacks for every viewer', () => {
    const f = fixture(); const a = viewer(), b = viewer(); f.hub.attach(a, 'cpp-1'); f.hub.attach(b, 'cpp-1');
    f.targets.set('cpp-1', { id: 'cpp-1', re_url: 'https://replacement.invalid' }); f.hub.refresh();
    expect(f.opened).toHaveLength(2); expect(f.opened[0].stopped).toBe(true);
    f.opened[0].emit({ stale: true }); f.opened[1].emit({ fresh: true });
    expect(a.frames).toEqual([{ fresh: true }]); expect(b.frames).toEqual(a.frames); f.hub.close();
  });
  it('universe events reach every viewer even while its engine is unavailable', () => {
    const f = fixture(); const a = viewer(); f.hub.attach(a, 'missing'); f.hub.broadcast({ type: 'engines-changed' });
    expect(a.frames[a.frames.length - 1].type).toBe('engines-changed'); expect(f.opened).toEqual([]); f.hub.close();
  });
});

it('an upstream setup failure fails closed without a phantom subscription', () => {
  const client = viewer();
  const hub = new InstanceStreams(() => ({ id: 'cpp-1', re_url: 'https://fixture.invalid' }), () => { throw new Error('TLS unavailable'); });
  expect(() => hub.attach(client, 'cpp-1')).not.toThrow();
  expect(hub.snapshot()).toEqual([]);
  expect(client.frames).toEqual([{ type: 'engine-unavailable', engineId: 'cpp-1' }]);
  hub.close();
});
