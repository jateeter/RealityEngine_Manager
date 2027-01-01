import { test, expect } from './fixtures';
import { registryUrl } from '../registry-url';
import { httpsUrl } from '../https-url';

/**
 * The Universe view UI test of e2e/universe-view.spec.ts (#393), in Ladybird.
 * Same universe (RE_REGISTRY_URL), same frontend, same assertions; only the
 * browser differs. The backend API test there is browser-independent (it uses
 * Playwright's `request`), so it is not repeated here.
 */

const VIZ_URL = httpsUrl(process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173');

interface RegistryInstance {
  id: string;
}

test.describe('Universe view (#393) in Ladybird', () => {
  // The same 60 s budget as universe-view.spec.ts; the fixture adds its
  // launch allowance on top.
  test.describe.configure({ timeout: 60_000 });

  test('UI renders all engine cards with hidden-by-default domain tree, comparison sections, and localAI panel', async ({ lb, request }) => {
    const regRes = await request.get(registryUrl());
    expect(regRes.ok()).toBeTruthy();
    const registered: RegistryInstance[] = (await regRes.json()).instances ?? [];
    expect(registered.length).toBeGreaterThan(0);

    await lb.goto(VIZ_URL);
    await (await lb.find('nav-universe')).click();
    expect(await (await lb.find('universe-view')).visible()).toBe(true);
    const badge = await lb.find('universe-readonly-badge');
    // textContent, as toHaveText reads it: WebDriver's element text is the
    // rendered one, and the badge is text-transform: uppercase.
    expect((await badge.textContent()).trim()).toBe('read-only');

    // Every registered engine card appears, with its #493 domain tree hidden on startup
    for (const inst of registered) {
      const card = await lb.find(`universe-engine-card-${inst.id}`);
      expect(await card.visible(), `${inst.id} card visible`).toBe(true);
      const toggle = await card.find('domain-tree-toggle');
      expect(await toggle.attribute('aria-expanded')).toBe('false');
      expect(await lb.findAll(`universe-domain-tree-${inst.id}`)).toHaveLength(0);
    }

    // Expanding the first engine card's tree reveals only that card's tree
    const first = registered[0];
    await (await (await lb.find(`universe-engine-card-${first.id}`)).find('domain-tree-toggle')).click();
    expect(await (await lb.find(`universe-domain-tree-${first.id}`)).visible()).toBe(true);
    if (registered.length > 1) {
      expect(await lb.findAll(`universe-domain-tree-${registered[1].id}`)).toHaveLength(0);
    }

    // Corpus, input space, reality events & ISRE history, and relocated localAI panel are present
    for (const section of ['universe-corpus-table', 'universe-input-space-section',
      'universe-reality-events-section', 'localai-panel']) {
      expect(await (await lb.find(section)).visible(), `${section} visible`).toBe(true);
    }
  });
});
