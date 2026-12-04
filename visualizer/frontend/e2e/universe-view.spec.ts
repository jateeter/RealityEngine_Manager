import { test, expect, type APIRequestContext } from '@playwright/test';
import { registryUrl } from './registry-url';

/**
 * The Universe view, against the live universe: every instance the instance
 * registry holds is shown; each running one's corpus, input space and reality
 * events are read through the Visualizer backend and agree with the engine's
 * own routes.
 */
const VIZ_URL = process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173';
const VIZ_API = process.env.VIZ_BASE_URL ?? 'https://localhost:3001';

interface Instance { id: string; re_url: string; pe_url?: string; status?: string }

async function running(request: APIRequestContext): Promise<Instance[]> {
  const res = await request.get(registryUrl());
  return (((await res.json()).instances ?? []) as Instance[]).filter(i => !i.status || i.status === 'running');
}

test.describe('Universe view', () => {
  test('summarises every instance the instance registry holds', async ({ request }) => {
    const insts = await running(request);
    test.skip(insts.length === 0, 'no universe running');
    const body = await (await request.get(`${VIZ_API}/api/universe`)).json();
    for (const inst of insts) {
      const row = body.instances.find((r: any) => r.id === inst.id);
      expect(row, inst.id).toBeTruthy();
      expect(row.errors, inst.id).toEqual([]);
      const own = await (await request.get(`${inst.re_url.replace(/\/+$/, '')}/api/machines`)).json();
      expect(row.machines.count, inst.id).toBe((Array.isArray(own) ? own : own.machines).length);
    }
  });

  test('reads each instance\'s input space as its PE assembles it', async ({ request }) => {
    const insts = (await running(request)).filter(i => i.pe_url);
    test.skip(insts.length === 0, 'no universe running');
    for (const inst of insts) {
      const p = await (await request.get(`${VIZ_API}/api/universe/${inst.id}/perception`)).json();
      const own = await (await request.get(`${inst.pe_url!.replace(/\/+$/, '')}/api/state`)).json();
      const set = (own.assembledVector as any[]).filter(v => Number(typeof v === 'object' ? v?.value : v) !== 0).length;
      // The PE moves on between the two reads only if something pushes; a quiet universe agrees exactly.
      if (own.globalStep === p.pe.globalStep) expect(p.pe.set, inst.id).toBe(set);
      expect(p.pe.sources.length, inst.id).toBe(own.sources.length);
    }
  });

  test('shows the engines side by side: corpus, input space, reality events', async ({ page, request }) => {
    const insts = await running(request);
    test.skip(insts.length === 0, 'no universe running');
    await page.goto(VIZ_URL);
    await page.getByTestId('nav-universe').click();
    for (const inst of insts) await expect(page.getByTestId(`uv-card-${inst.id}`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('uv-corpus').locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('uv-tab-input').click();
    for (const inst of insts.filter(i => i.pe_url)) await expect(page.getByTestId(`uv-strip-${inst.id}`)).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('uv-tab-events').click();
    for (const inst of insts) await expect(page.getByTestId(`uv-events-${inst.id}`)).toBeVisible();
  });
});
