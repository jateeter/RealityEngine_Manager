import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { readWindowInstance, writeWindowInstance, instanceHeaders, boundFetch, createBoundHttp, boundSocketUrl, instanceWindowUrl } from '../../windowBinding';
import { useVisualizerStore } from '../../store';
import { loadEngineSelection, saveEngineSelection } from '../../machineSelection';
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); window.history.replaceState({}, '', '/?keep=yes'); useVisualizerStore.setState({ activeEngineId: null }); });
afterEach(() => vi.restoreAllMocks());
describe('window-owned engine binding', () => {
  it('uses URL first, session second, never the backend default or localStorage', () => {
    localStorage.setItem('activeEngineId', 'foreign'); expect(readWindowInstance()).toBeNull();
    writeWindowInstance('cpp-1'); expect(instanceHeaders()).toEqual({ 'X-RE-Instance': 'cpp-1' });
    expect(sessionStorage.getItem('re:window-instance')).toBe('cpp-1');
    window.history.replaceState({}, '', '/?instance=lsp-1'); expect(readWindowInstance()).toBe('lsp-1');
    window.history.replaceState({}, '', '/'); expect(readWindowInstance()).toBe('cpp-1');
  });
  it('keeps unknown/invalid URL bindings unavailable', () => {
    window.history.replaceState({}, '', '/?instance=missing'); expect(readWindowInstance()).toBe('missing');
    window.history.replaceState({}, '', '/?instance=%0A'); expect(readWindowInstance()).toBe('invalid-window-binding');
  });
  it('a switch updates only window URL/session and retains other query parameters', () => {
    const count = localStorage.length; useVisualizerStore.getState().setActiveEngineId('lsp-1');
    expect(new URL(window.location.href).searchParams.get('keep')).toBe('yes'); expect(localStorage.length).toBe(count);
    expect(boundSocketUrl()).toMatch(/\/ws\?instance=lsp-1$/);
    expect(new URL(instanceWindowUrl('cpp-1')).searchParams.get('instance')).toBe('cpp-1'); expect(readWindowInstance()).toBe('lsp-1');
  });
  it('scopes axios requests and refuses late responses from the old engine', async () => {
    writeWindowInstance('cpp-1'); let done: ((r: any) => void) | undefined;
    const client = createBoundHttp({ adapter: config => new Promise(resolve => { done = data => resolve({ data, status: 200, statusText: 'OK', headers: {}, config }); }) });
    const call = client.get('/api/pe/state'); await vi.waitFor(() => expect(done).toBeDefined());
    writeWindowInstance('lsp-1'); done!({ wrong: true }); await expect(call).rejects.toThrow('Superseded');
    const current = createBoundHttp({ adapter: async config => ({ data: config.headers.get('X-RE-Instance'), status: 200, statusText: 'OK', headers: {}, config }) });
    expect((await current.get('/api/pe/state')).data).toBe('lsp-1');
  });
  it('never supersedes cross-instance Universe view reads on a binding switch (#393)', async () => {
    writeWindowInstance('cpp-1'); const pending: Array<(r: any) => void> = [];
    const client = createBoundHttp({ adapter: config => new Promise(resolve => { pending.push(data => resolve({ data, status: 200, statusText: 'OK', headers: {}, config })); }) });
    const calls = ['/api/universe', '/api/universe/lsp-1/machines', '/api/universe/go-1/perception'].map(u => client.get(u));
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    writeWindowInstance('lsp-1'); pending.forEach(done => done({ ok: true }));
    for (const call of calls) expect((await call).data).toEqual({ ok: true });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    writeWindowInstance('cpp-1'); const late = boundFetch('/api/universe?x=1'); writeWindowInstance('lsp-1');
    await expect(late).resolves.toBeInstanceOf(Response); expect(fetch).toHaveBeenCalledTimes(1);
    // A look-alike path is still bound.
    const other = createBoundHttp({ adapter: config => new Promise(resolve => { pending.push(data => resolve({ data, status: 200, statusText: 'OK', headers: {}, config })); }) });
    writeWindowInstance('cpp-1'); const bound = other.get('/api/universes'); await vi.waitFor(() => expect(pending).toHaveLength(4));
    writeWindowInstance('lsp-1'); pending[3]({}); await expect(bound).rejects.toThrow('Superseded');
  });
  it('scopes direct fetches without losing caller headers', async () => {
    writeWindowInstance('cpp-1'); const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    await boundFetch('/api/pe/state', { headers: { 'X-Test': 'yes' } });
    const headers = fetch.mock.calls[0][1]!.headers as Headers;
    expect(headers.get('X-RE-Instance')).toBe('cpp-1'); expect(headers.get('X-Test')).toBe('yes');
  });
  it('saved selections for one instance cannot clobber another', () => {
    saveEngineSelection('cpp-1', [{ id: 'cpp-machine', name: 'cpp' }]); saveEngineSelection('lsp-1', [{ id: 'lsp-machine', name: 'lsp' }]);
    saveEngineSelection('cpp-1', []); expect(loadEngineSelection('cpp-1')).toEqual([]); expect(loadEngineSelection('lsp-1')[0].id).toBe('lsp-machine');
  });
});
