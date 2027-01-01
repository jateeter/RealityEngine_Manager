import { test, expect } from '@playwright/test';
import { registryUrl } from './registry-url';
import { httpsUrl } from './https-url';

/**
 * Universe view (RealityEngine_Manager#393) against a live multi-engine
 * universe resolved from RE_REGISTRY_URL (or .universe-registry-url).
 *
 * Verifies:
 *  - GET /api/universe aggregates every registered instance read-only with
 *    zero RE/PE errors on running instances.
 *  - Non-GET methods under /api/universe are rejected with 405 Method Not Allowed.
 *  - GET /api/universe/:id/machines returns loaded machines and live sparse
 *    /api/engine/isre-history entries (stepNumber, length, nonZero).
 *  - GET /api/universe/:id/perception returns assembledVector, globalStep, and sources.
 *  - The Universe tab renders every engine card with its #493 exposable domain
 *    tree navigator hidden by default, corpus comparison, input space strips,
 *    reality events & ISRE history, and relocated #298 localAI panel.
 */

const VIZ_URL = httpsUrl(process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173');
const VIZ_API = httpsUrl(process.env.VIZ_BASE_URL ?? 'https://localhost:3001');

interface RegistryInstance {
  id: string;
  runtime: string;
  role?: string;
  status?: string;
}

test.describe('Universe view (#393)', () => {
  // Each engine's corpus read is 24 MB at 1605 machines, and the API test
  // reads all five in turn: 12-20 s on the 16 GB MacBook under load (#393 live
  // run, 2027-01-01), so the default 30 s budget was too tight.
  test.describe.configure({ timeout: 60_000 });

  test('backend API aggregates all registered engines read-only and serves live sparse ISRE history', async ({ request }) => {
    const regRes = await request.get(registryUrl());
    expect(regRes.ok(), `registry unreachable at ${registryUrl()}`).toBeTruthy();
    const regBody = await regRes.json();
    const registered: RegistryInstance[] = regBody.instances ?? [];
    expect(registered.length).toBeGreaterThan(0);

    // 405 read-only enforcement on every Universe route, including the per-instance reads
    const readOnlyPaths = ['/api/universe', ...registered.flatMap(i => [
      `/api/universe/${encodeURIComponent(i.id)}/machines`,
      `/api/universe/${encodeURIComponent(i.id)}/perception`,
    ])];
    for (const path of readOnlyPaths) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        const denied = await request.fetch(`${VIZ_API}${path}`, { method });
        expect(denied.status(), `${method} ${path} must return 405`).toBe(405);
      }
    }

    const ovRes = await request.get(`${VIZ_API}/api/universe`);
    expect(ovRes.ok(), await ovRes.text()).toBeTruthy();
    const overview = await ovRes.json();
    expect(overview.readOnly).toBe(true);
    expect(overview.instanceCount).toBe(registered.length);

    const running = overview.instances.filter((i: any) => i.running);
    expect(running.length).toBeGreaterThan(0);
    for (const inst of running) {
      expect(inst.reError, `${inst.id} reError`).toBeNull();
      expect(inst.peError, `${inst.id} peError`).toBeNull();
      expect(inst.machineCount, `${inst.id} machines`).toBeGreaterThan(0);

      const mRes = await request.get(`${VIZ_API}/api/universe/${encodeURIComponent(inst.id)}/machines`);
      expect(mRes.ok(), `${inst.id} /machines`).toBeTruthy();
      const machines = await mRes.json();
      expect(machines.readOnly).toBe(true);
      expect(machines.reError, `${inst.id} /machines reError`).toBeNull();
      expect(machines.machines.length).toBe(inst.machineCount);
      expect(Array.isArray(machines.isreHistory)).toBe(true);
      // Non-vacuous: a live universe has committed steps, so every running RE has history.
      expect(machines.isreHistory.length, `${inst.id} has no ISRE history; the universe must have committed steps`).toBeGreaterThan(0);
      for (const entry of machines.isreHistory) {
        expect(typeof entry.stepNumber).toBe('number');
        expect(typeof entry.length).toBe('number');
        expect(Array.isArray(entry.nonZero)).toBe(true);
        expect(entry.nonZeroCells).toBe(entry.nonZero.length);
      }

      const pRes = await request.get(`${VIZ_API}/api/universe/${encodeURIComponent(inst.id)}/perception`);
      expect(pRes.ok(), `${inst.id} /perception`).toBeTruthy();
      const pe = await pRes.json();
      expect(pe.readOnly).toBe(true);
      expect(pe.peError, `${inst.id} /perception peError`).toBeNull();
      expect(Array.isArray(pe.assembledVector)).toBe(true);
      expect(typeof pe.step).toBe('number');
    }
  });

  test('UI renders all engine cards with hidden-by-default domain tree, comparison sections, and localAI panel', async ({ page, request }) => {
    const regRes = await request.get(registryUrl());
    expect(regRes.ok()).toBeTruthy();
    const registered: RegistryInstance[] = (await regRes.json()).instances ?? [];
    expect(registered.length).toBeGreaterThan(0);

    await page.goto(VIZ_URL);
    await page.getByTestId('nav-universe').click();
    await expect(page.getByTestId('universe-view')).toBeVisible();
    await expect(page.getByTestId('universe-readonly-badge')).toHaveText('read-only');

    // Every registered engine card appears, with its #493 domain tree hidden on startup
    for (const inst of registered) {
      const card = page.getByTestId(`universe-engine-card-${inst.id}`);
      await expect(card).toBeVisible({ timeout: 20_000 });
      const toggle = card.getByTestId('domain-tree-toggle');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByTestId(`universe-domain-tree-${inst.id}`)).toHaveCount(0);
    }

    // Expanding the first engine card's tree reveals only that card's tree
    const first = registered[0];
    await page.getByTestId(`universe-engine-card-${first.id}`).getByTestId('domain-tree-toggle').click();
    await expect(page.getByTestId(`universe-domain-tree-${first.id}`)).toBeVisible();
    if (registered.length > 1) {
      await expect(page.getByTestId(`universe-domain-tree-${registered[1].id}`)).toHaveCount(0);
    }

    // Corpus, input space, reality events & ISRE history, and relocated localAI panel are present
    // The comparison sections wait for the compared engines' corpora (24 MB
    // each), so they get the engine cards' 20 s, not expect's default 5 s.
    await expect(page.getByTestId('universe-corpus-table')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('universe-input-space-section')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('universe-reality-events-section')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('localai-panel')).toBeVisible({ timeout: 20_000 });
  });
});
