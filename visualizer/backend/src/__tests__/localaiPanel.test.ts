import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  LocalAiPanel, PanelError, collectionOf, localaiUrl, openclawAgents, openclawConfig, readOpenClawAgents, type Http,
} from '../localai/panel.js';

// A stub localAI that records each call and answers the panel's routes.
function stub(answers: Record<string, { status: number; data: any }> = {}) {
  const calls: { method: string; url: string; body?: any; headers?: any }[] = [];
  const answer = (method: string, url: string) => {
    const path = url.replace(/^https:\/\/localai\.invalid/, '').replace(/^https:\/\/gw\.invalid/, 'GW');
    return answers[`${method} ${path}`] ?? answers[`${method} ${path.split('?')[0]}`] ?? { status: 200, data: { ok: true, path } };
  };
  const http: Http = {
    get: async (url, headers) => { calls.push({ method: 'GET', url, headers }); return answer('GET', url); },
    post: async (url, body) => { calls.push({ method: 'POST', url, body }); return answer('POST', url); },
    postForm: async (url, form) => { calls.push({ method: 'FORM', url, body: form }); return answer('FORM', url); },
    delete: async url => { calls.push({ method: 'DELETE', url }); return answer('DELETE', url); },
  };
  return { http, calls };
}

const base = () => 'https://localai.invalid';

describe('where localAI is', () => {
  it('takes the instance registry service before the environment', () => {
    expect(localaiUrl({ localai_api: { url: 'https://localhost:4000/' } }, { LOCAL_AI_API_URL: 'https://x:1' })).toBe('https://localhost:4000');
    expect(localaiUrl({}, { LOCAL_AI_API_URL: 'https://x:1' })).toBe('https://x:1');
    expect(localaiUrl(undefined, {})).toBeNull();
  });

  it('answers 503 when there is no localAI at all', async () => {
    const panel = new LocalAiPanel(stub().http, () => null);
    await expect(panel.documents('localai_docs')).rejects.toMatchObject({ status: 503 });
    await expect(panel.overview()).rejects.toMatchObject({ status: 503 });
  });
});

describe('collections', () => {
  it('defaults to localai_docs and refuses any other name', () => {
    expect(collectionOf(undefined)).toBe('localai_docs');
    expect(collectionOf('health_docs')).toBe('health_docs');
    expect(() => collectionOf('other')).toThrow(PanelError);
  });
});

describe('the localAI calls', () => {
  it('lists, adds, removes and inspects through localAI routes with the collection', async () => {
    const { http, calls } = stub();
    const panel = new LocalAiPanel(http, base);
    await panel.documents('health_docs');
    await panel.addText('health_docs', 'hello', ' notes.md ');
    await panel.remove('health_docs', 'health/sleep_quality.md');
    await panel.inspect('localai_docs', 'sleep', 500);
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      'GET https://localai.invalid/rag/documents?collection=health_docs',
      'POST https://localai.invalid/rag/ingest/text?collection=health_docs',
      'DELETE https://localai.invalid/rag/documents?collection=health_docs&source=health%2Fsleep_quality.md',
      'POST https://localai.invalid/rag/inspect',
    ]);
    expect(calls[1].body).toEqual({ text: 'hello', source: 'notes.md' });
    expect(calls[3].body).toEqual({ question: 'sleep', collection: 'localai_docs', k: 50 });
  });

  it('uploads a file as multipart with its name', async () => {
    const { http, calls } = stub();
    await new LocalAiPanel(http, base).addFile('localai_docs', 'a.md', Buffer.from('# A'));
    const form = calls[0].body as FormData;
    const file = form.get('file') as File;
    expect(calls[0].url).toBe('https://localai.invalid/rag/ingest/file?collection=localai_docs');
    expect(file.name).toBe('a.md');
    expect(await file.text()).toBe('# A');
  });

  it('refuses empty input before calling localAI', async () => {
    const { http, calls } = stub();
    const panel = new LocalAiPanel(http, base);
    await expect(panel.addText('localai_docs', '  ', 'x')).rejects.toMatchObject({ status: 400 });
    await expect(panel.addText('localai_docs', 'x', '')).rejects.toMatchObject({ status: 400 });
    await expect(panel.agentTurn(' ')).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it("passes localAI's 404 and 400 through and turns anything else into 502", async () => {
    const { http } = stub({
      'DELETE /rag/documents': { status: 404, data: { detail: "no source 'x' in localai_docs" } },
      'POST /rag/inspect': { status: 500, data: 'boom' },
    });
    const panel = new LocalAiPanel(http, base);
    await expect(panel.remove('localai_docs', 'x')).rejects.toMatchObject({ status: 404, message: expect.stringContaining("no source 'x'") });
    await expect(panel.inspect('localai_docs', 'q', 5)).rejects.toMatchObject({ status: 502 });
  });

  it('runs an agent turn with the user message and returns its tool calls', async () => {
    const turn = { answer: 'fine', tool_calls_made: 1, tool_calls: [{ name: 'health_search', args: { query: 'sleep' }, result: '…' }] };
    const { http, calls } = stub({ 'POST /graph/agent': { status: 200, data: turn } });
    expect(await new LocalAiPanel(http, base).agentTurn('how is my sleep?')).toEqual(turn);
    expect(calls[0].body).toEqual({ messages: [{ role: 'user', content: 'how is my sleep?' }] });
  });

  it('shows the status even when the agent tools cannot be read', async () => {
    const { http } = stub({ 'GET /graph/agent/tools': { status: 404, data: { detail: 'Not Found' } } });
    const o = await new LocalAiPanel(http, base).overview();
    expect(o.status).toMatchObject({ path: '/rag/status' });
    expect(o.agent).toBeNull();
    expect(o.agentError).toContain('404');
  });
});

describe('OpenClaw agents', () => {
  function home() {
    const dir = mkdtempSync(join(tmpdir(), 'oc-'));
    const wsA = join(dir, 'workspaces', 'machine-behaviors', 'a');
    const wsC = join(dir, 'clones', 'clone-1');
    for (const w of [wsA, wsC]) mkdirSync(w, { recursive: true });
    writeFileSync(join(wsA, 'oc-agent.json'), JSON.stringify({ machine: { id: 'BSX118_x', name: 'X', domain: 'built-space' } }));
    const long = 'built-space-well-community-and-hr-emergency-preparednes-93ab427c';
    writeFileSync(join(dir, 'openclaw.json'), JSON.stringify({ agents: { entries: {
      main: { model: { primary: 'ollama/m' }, workspace: join(dir, 'workspace') },
      [long]: { name: 'X agent', model: { primary: 'ollama/m' }, workspace: wsA },
      'clone-1': { model: 'ollama/m', workspace: wsC },
    } } }));
    return { dir, long };
  }

  it('reads each agent with its model, the machine it follows, a shortened id and clones', () => {
    const { dir, long } = home();
    const { agents } = readOpenClawAgents(dir);
    const byId = Object.fromEntries(agents.map(a => [a.id, a]));
    expect(Object.keys(byId).sort()).toEqual([long, 'clone-1', 'main'].sort());
    expect(byId[long]).toMatchObject({ name: 'X agent', model: 'ollama/m', idShortened: true, clone: false,
      machine: { id: 'BSX118_x', name: 'X', domain: 'built-space' }, loaded: null });
    expect(byId['clone-1']).toMatchObject({ clone: true, machine: null, model: 'ollama/m' });
    expect(byId.main.idShortened).toBe(false);
  });

  it('marks what the gateway serves when it has a token, and says why when it cannot ask', async () => {
    const { dir, long } = home();
    const { http, calls } = stub({ 'GET GW/v1/models': { status: 200, data: { data: [{ id: `openclaw/${long}` }, { id: 'openclaw/main' }] } } });
    const out = await openclawAgents(http, { stateDir: dir, gatewayUrl: 'https://gw.invalid', token: 't0k' });
    expect(calls[0].headers).toEqual({ authorization: 'Bearer t0k' });
    expect(out.gateway).toMatchObject({ asked: true, served: 2, error: null });
    expect(Object.fromEntries(out.agents.map(a => [a.id, a.loaded]))).toEqual({ [long]: true, main: true, 'clone-1': false });
    const none = await openclawAgents(stub().http, { stateDir: dir, gatewayUrl: 'https://gw.invalid', token: null });
    expect(none.gateway).toMatchObject({ asked: false, error: expect.stringContaining('token') });
    expect(none.agents.every(a => a.loaded === null)).toBe(true);
  });

  it('answers 404 with no OpenClaw config', () => {
    expect(() => readOpenClawAgents(join(tmpdir(), 'no-such-openclaw'))).toThrow(/no OpenClaw config/);
  });

  it('takes the gateway from the instance registry and the token from its file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tok-'));
    writeFileSync(join(dir, 't'), 'secret\n');
    const cfg = openclawConfig({ openclaw_gateway: { url: 'https://localhost:18789/' } },
      { OPENCLAW_STATE_DIR: '/s', OPENCLAW_GATEWAY_TOKEN_FILE: join(dir, 't') });
    expect(cfg).toEqual({ stateDir: '/s', gatewayUrl: 'https://localhost:18789', token: 'secret' });
  });
});
