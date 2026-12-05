import { test, expect, type APIRequestContext } from '@playwright/test';
import { registryUrl } from './registry-url';
import { localAIUrl } from './localai-stimulus';
import { httpsUrl } from './https-url';

/**
 * The localAI panel (RealityEngine_Manager#298), against a live localAI resolved
 * from the instance registry, through the Visualizer backend as the panel calls it.
 *
 * - A document added through the panel is listed, ranks first in Inspect, and a
 *   `/graph/rag` on its question lights `localai/rag_retrieval` with a non-zero
 *   document count on every engine. Removed, it leaves the list and retrieval.
 * - An agent turn from the panel reports its tool calls and lights
 *   `localai/agent_activity` on every engine.
 * - The OpenClaw agents the panel lists are the gateway config's.
 * - The tab renders the collection in the Perception view.
 *
 * Skipped where no localAI runs (the instance registry names no localai_api).
 * Removing a default-corpus source is not exercised: it returns only at a
 * localAI restart, which a spec does not cause.
 */
const VIZ_URL = httpsUrl(process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173');
const VIZ_API = httpsUrl(process.env.VIZ_BASE_URL ?? 'https://localhost:3001');
const SOURCE = `e2e-localai-panel-${Date.now()}.md`;
const QUESTION = 'flamingo stance balance drill after lunch';
const TEXT = '# Flamingo stance\n\nThe flamingo stance balance drill: stand on one leg for thirty seconds after lunch, then switch.';

interface Instance { id: string; pe_url: string; role?: string }

async function instances(request: APIRequestContext): Promise<Instance[]> {
  const res = await request.get(registryUrl());
  return ((await res.json()).instances ?? []) as Instance[];
}

/** The sensor's last value on one PE, or null when it has none. */
async function sensorValue(request: APIRequestContext, peUrl: string, name: string): Promise<number[] | null> {
  const res = await request.get(`${peUrl.replace(/\/+$/, '')}/api/sources`);
  if (!res.ok()) return null;
  const body = await res.json();
  const list: any[] = Array.isArray(body) ? body : (body.sources ?? []);
  const src = list.find(s => s.name === name || s.id === name.replace('/', '_') || s.sensorId === name.replace('/', '_'));
  const v = src?.lastValue ?? src?.value ?? null;
  return Array.isArray(v) ? v.map(Number) : null;
}

test.describe('localAI panel', () => {
  test.describe.configure({ mode: 'serial' });
  let localai: string | null = null;

  test.beforeAll(async ({ request }) => {
    localai = await localAIUrl(request);
  });

  test.beforeEach(() => {
    test.skip(!localai, 'no localAI in the instance registry (services.localai_api)');
  });

  test.afterAll(async ({ request }) => {
    if (localai) await request.delete(`${VIZ_API}/api/localai-panel/documents`, { params: { collection: 'localai_docs', source: SOURCE } });
  });

  test('a document added is listed, inspected, retrieved on every engine, and removed', async ({ request }) => {
    test.setTimeout(360_000); // /graph/rag runs the model, rewrites included
    const add = await request.post(`${VIZ_API}/api/localai-panel/documents/file`, {
      data: { collection: 'localai_docs', filename: SOURCE, contentBase64: Buffer.from(TEXT).toString('base64') },
    });
    expect(add.ok(), await add.text()).toBeTruthy();
    expect((await add.json()).ingested_chunks).toBeGreaterThan(0);

    const listed = await (await request.get(`${VIZ_API}/api/localai-panel/documents`, { params: { collection: 'localai_docs' } })).json();
    expect(listed.sources.find((s: any) => s.source === SOURCE)).toMatchObject({ seed: false });

    const inspected = await (await request.post(`${VIZ_API}/api/localai-panel/inspect`,
      { data: { collection: 'localai_docs', question: QUESTION, k: 3 } })).json();
    expect(inspected.chunks[0].source).toBe(SOURCE);

    // /graph/rag on the question: localAI writes its retrieval to every engine.
    const rag = await request.post(`${localai}/graph/rag`, { data: { question: QUESTION }, timeout: 300_000 });
    expect(rag.ok(), await rag.text()).toBeTruthy();
    expect((await rag.json()).sources).toContain(SOURCE);
    for (const inst of await instances(request)) {
      const v = await sensorValue(request, inst.pe_url, 'localai/rag_retrieval');
      expect(v, `${inst.id}: localai/rag_retrieval`).not.toBeNull();
      expect(v![0], `${inst.id}: document count`).toBeGreaterThan(0);
    }

    const removed = await request.delete(`${VIZ_API}/api/localai-panel/documents`, { params: { collection: 'localai_docs', source: SOURCE } });
    expect(await removed.json()).toMatchObject({ deleted: expect.any(Number), seed: false, returnsOnRestart: false });
    const after = await (await request.post(`${VIZ_API}/api/localai-panel/inspect`,
      { data: { collection: 'localai_docs', question: QUESTION, k: 3 } })).json();
    expect(after.chunks.map((c: any) => c.source)).not.toContain(SOURCE);
  });

  test('an agent turn reports its tool calls and lights agent activity on every engine', async ({ request }) => {
    test.setTimeout(360_000);
    const res = await request.post(`${VIZ_API}/api/localai-panel/agent/turn`, {
      data: { message: 'Use health_search to say in one sentence what HRV reflects.' }, timeout: 330_000,
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    const turn = await res.json();
    expect(turn.answer.length).toBeGreaterThan(0);
    expect(turn.tool_calls.length).toBe(turn.tool_calls_made);
    expect(turn.tool_calls_made).toBeGreaterThan(0);
    for (const inst of await instances(request)) {
      const v = await sensorValue(request, inst.pe_url, 'localai/agent_activity');
      expect(v, `${inst.id}: localai/agent_activity`).not.toBeNull();
      expect(v![0], `${inst.id}: tool calls`).toBeGreaterThan(0);
    }
  });

  test('the OpenClaw agents listed are the gateway config\'s, each with its machine', async ({ request }) => {
    const res = await request.get(`${VIZ_API}/api/localai-panel/openclaw/agents`);
    test.skip(res.status() === 404, 'no OpenClaw config on this host');
    const body = await res.json();
    expect(body.agents.length).toBeGreaterThan(0);
    const behaviors = body.agents.filter((a: any) => a.id !== 'main' && !a.clone);
    expect(behaviors.every((a: any) => a.machine?.id)).toBeTruthy();
    if (body.gateway.asked && !body.gateway.error) expect(behaviors.every((a: any) => a.loaded)).toBeTruthy();
  });

  test('the Perception view shows the localAI tab with the default corpus', async ({ page }) => {
    await page.goto(VIZ_URL);
    await page.getByRole('button', { name: /Perception/i }).first().click().catch(() => undefined);
    await page.getByRole('button', { name: /localAI/ }).click();
    await expect(page.getByTestId('localai-panel')).toBeVisible();
    await expect(page.getByTestId('localai-sources')).toContainText('health/', { timeout: 20_000 });
  });
});
