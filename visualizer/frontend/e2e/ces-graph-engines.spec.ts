/**
 * ces-graph-engines.spec.ts — on every engine, in 2D and 3D, a machine's CES
 * graph draws its arcs, and stepping the universe shows the events that step
 * matched and activated (RealityEngine_Manager#250).
 *
 * #251 fixed what made arcs and activity vanish on cpp and lsp: one step
 * stream per engine, both stream framings, steps without `machineResults`,
 * id-keyed caches surviving a switch. It was verified with an idle universe.
 * This spec steps one.
 *
 * Fall Detection is the subject: a declared id (`machine-falldetection`, the
 * same on every engine), 13 transitions over 7 sequences, and an input region
 * a step can drive directly. For each instance in the instance registry, in
 * order and then back to the first (so the switch goes to and from Scala):
 *   - the Manager is switched to it and the machine's tooltip opened and
 *     pinned, in 2D and then in 3D;
 *   - the CES graph draws all 13 arcs;
 *   - four steps drive the machine's input through its "confirmed fall"
 *     sequence, each a `POST /api/perceive` to that instance's RE;
 *   - after each, the graph's activated and matched events are exactly the
 *     ones that step's own response reported. No engine is the baseline:
 *     each is held to its own step data.
 */

import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { registryUrl } from './registry-url';

const VIZ_URL = process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173';
const MACHINE = 'machine-falldetection';
const ARCS = 13;
/** fall-conf-v1 … v4: motion, severe, severe, sustained stillness. */
const DRIVE: Array<[number, number]> = [[1, 0], [2, 0], [3, 0], [3, 1]];

type Instance = { id: string; re_url: string; status?: string };
type Activity = { activated: string[]; matched: string[] };

async function instances(request: APIRequestContext): Promise<Instance[]> {
  const reg = await (await request.get(registryUrl())).json();
  return (reg.instances as Instance[]).filter(i => !i.status || i.status === 'running');
}

/** One step on `re`, driving only this machine's input; what the step reports for it. */
async function step(request: APIRequestContext, re: string, input: [number, number]): Promise<Activity> {
  const ex = await (await request.get(`${re}/api/machines/${MACHINE}/export`)).json();
  const m = ex.machine ?? ex;
  const { offset } = m.perceptualMapping.input;
  const state = await (await request.get(`${re}/api/perceptual-simulation/state`)).json();
  const length = (state.state ?? state).perceptualSpace.length;
  const vector = new Array<number>(length).fill(0);
  vector[offset] = input[0]; vector[offset + 1] = input[1];
  const res = await request.post(`${re}/api/perceive`, { data: { vector, only: { machineNames: [m.name] } } });
  expect(res.ok(), `POST ${re}/api/perceive`).toBe(true);
  const body = await res.json();
  const seqs = (body.step ?? body).machineResults?.[MACHINE]?.transitionResult?.sequenceResults ?? {};
  const all = (k: 'activatedEvents' | 'matchedEvents') =>
    [...new Set(Object.values<Record<string, string[]>>(seqs).flatMap(s => s[k] ?? []))].sort();
  return { activated: all('activatedEvents'), matched: all('matchedEvents') };
}

/** What the open panel's CES graph shows: arcs, and the events painted active or matched. */
async function painted(page: Page) {
  return page.locator('.mgv-tooltip').evaluate(tip => {
    // The paints the graph uses, resolved the way the browser resolves them.
    const probe = document.createElement('div');
    document.body.append(probe);
    probe.style.color = 'var(--re-cyan, #06b6d4)';
    const active = getComputedStyle(probe).color;
    probe.style.color = '#fbbf24';
    const matched = getComputedStyle(probe).color;
    probe.remove();
    const circles = Array.from(tip.querySelectorAll('g.tt-graph circle')) as Array<SVGCircleElement & { __data__?: { id?: string } }>;
    const ids = (paint: string) => circles
      .filter(c => getComputedStyle(c).stroke === paint)
      .map(c => c.__data__?.id ?? '?').sort();
    return {
      arcs: tip.querySelectorAll('g.tt-graph line').length,
      activated: ids(active),
      matched: ids(matched),
    };
  });
}

/** Open the machine's tooltip in the current view and pin it. */
async function openPinned(page: Page, view: '2D' | '3D') {
  const tip = page.locator('.mgv-tooltip');
  const centre = view === '2D'
    ? () => page.locator('g.node').evaluateAll((els, id) => {
        const el = els.find(e => (e as unknown as { __data__?: { id?: string } }).__data__?.id === id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, MACHINE)
    : () => page.getByTestId('graph-3d').evaluate((el, id) => {
        const g = (el as unknown as { __graph3d?: {
          graphData(): { nodes: Array<{ id: string; x?: number; y?: number; z?: number }> };
          graph2ScreenCoords(x: number, y: number, z: number): { x: number; y: number };
        } }).__graph3d;
        const n = g?.graphData().nodes.find(n => n.id === id);
        if (!g || !n || n.x === undefined) return null;
        const c = el.querySelector('canvas')!.getBoundingClientRect();
        const s = g.graph2ScreenCoords(n.x, n.y!, n.z!);
        return { x: c.x + s.x, y: c.y + s.y };
      }, MACHINE);

  for (let attempt = 0; attempt < 5 && !(await tip.isVisible()); attempt++) {
    const c = await centre();
    expect(c, `${MACHINE} is in the ${view} graph`).not.toBeNull();
    await page.mouse.move(2, 2);
    await page.mouse.move(c!.x, c!.y, { steps: 4 });
    await tip.waitFor({ state: 'visible', timeout: 4_000 }).catch(() => {});
  }
  await expect(tip, `${view}: the ${MACHINE} tooltip opens`).toBeVisible();
  await expect(tip.locator('.mgv-tooltip-title')).toHaveText('Fall Detection');
  await tip.locator('.mgv-tooltip-pin').click();
  await expect(tip).toHaveClass(/mgv-tooltip-pinned/);
  // Off the panel and the graph: the pinned panel stays, and no hover moves it.
  await page.mouse.move(2, 2);
}

test.describe('CES graph on every engine (#250)', () => {
  test.use({ viewport: { width: 1600, height: 1000 } });

  test('arcs drawn and each step\'s activity shown, in 2D and 3D, switching engines in turn', async ({ page, request }) => {
    test.setTimeout(600_000);
    const all = await instances(request);
    expect(all.length, 'instances in the instance registry').toBeGreaterThan(1);
    const order = [...all, all[0]];

    for (const inst of order) {
      const sw = await request.post('/api/engines/active', { data: { id: inst.id } });
      expect(sw.ok(), `switch to ${inst.id}`).toBe(true);

      for (const view of ['2D', '3D'] as const) {
        const label = `${inst.id} ${view}`;
        await page.goto(VIZ_URL);
        await page.locator('g.node').first().waitFor({ timeout: 60_000 });
        const active = await (await request.get('/api/engines')).json();
        expect(active.activeId, `${label}: the Manager's active engine`).toBe(inst.id);
        if (view === '3D') {
          await page.getByTestId('graph-3d-toggle').click();
          await page.getByTestId('graph-3d').locator('canvas').waitFor({ timeout: 30_000 });
          await page.waitForTimeout(6_000);   // let the 3D layout settle
        } else {
          await page.waitForTimeout(4_000);   // let the 2D layout settle
        }
        await openPinned(page, view);

        await expect.poll(async () => (await painted(page)).arcs, { message: `${label}: arcs drawn`, timeout: 15_000 })
          .toBe(ARCS);

        for (const input of DRIVE) {
          const want = await step(request, inst.re_url, input);
          // Activated wins over matched in the paint, so a matched event the
          // same step also activated shows as activated.
          const wantMatched = want.matched.filter(id => !want.activated.includes(id));
          await expect.poll(async () => {
            const got = await painted(page);
            return { activated: got.activated, matched: got.matched };
          }, { message: `${label}, input ${JSON.stringify(input)}: the graph shows the step's own activity`, timeout: 15_000 })
            .toEqual({ activated: want.activated, matched: wantMatched });
          console.log(`  ✓ ${label} ${JSON.stringify(input)}: ${ARCS} arcs; activated ${want.activated.join(',') || '—'}; matched ${wantMatched.join(',') || '—'}`);
        }
      }
    }
  });

  // The test above reloads for each engine. What #251 found broken survived a
  // switch *within* a page: the id-keyed export cache, an open or pinned
  // panel, the last step. localAI's machines are where that shows, because
  // their ids are minted per engine (`localai/rag_corrective_cycle` is
  // machine-01a24206-c2a6-… on cpp and machine-01a24206-c864-… on lsp), so a
  // stale id asks the new engine for a machine it has never heard of.
  test('switching engines in the page re-resolves a minted-id machine and keeps the arcs', async ({ page, request }) => {
    test.setTimeout(600_000);
    const MINTED = 'localai/rag_corrective_cycle';
    const all = await instances(request);
    expect(all.length, 'instances in the instance registry').toBeGreaterThan(1);

    /** The id `inst` gave a machine, and what its export declares. */
    const resolve = async (inst: Instance, name: string) => {
      const list = await (await request.get(`${inst.re_url}/api/machines`)).json();
      const id = (Array.isArray(list) ? list : list.machines).find((m: { name: string }) => m.name === name)?.id as string;
      const ex = await (await request.get(`${inst.re_url}/api/machines/${id}/export`)).json();
      const seqs = (ex.machine ?? ex).sequences as Array<{ events: Array<{ nextEventIds?: string[] }> }>;
      return {
        id,
        events: seqs.reduce((n, s) => n + s.events.length, 0),
        arcs: seqs.reduce((n, s) => n + s.events.reduce((k, e) => k + (e.nextEventIds?.length ?? 0), 0), 0),
      };
    };

    const tip = page.locator('.mgv-tooltip');
    const title = (name: string) => (name === MACHINE ? 'Fall Detection' : name);
    /** The node's centre, once it is still and is what the pointer would hit there. */
    const reachable = (id: string) => page.locator('g.node').evaluateAll(async (els, id) => {
      const at = () => {
        const el = els.find(e => (e as unknown as { __data__?: { id?: string } }).__data__?.id === id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      };
      const a = at();
      await new Promise(r => setTimeout(r, 400));
      const b = at();
      if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) > 0.5) return null;
      const hit = document.elementFromPoint(b.x, b.y)?.closest('g.node') as unknown as { __data__?: { id?: string } } | null;
      return hit?.__data__?.id === id ? b : null;
    }, id);
    const hoverOpen = async (id: string, name: string) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        // Off the graph first: wherever the last click left the pointer (the
        // engine dropdown's row, a panel's ✕) is over some other node once
        // the dropdown or panel goes, and that node's panel would cover this one.
        await page.mouse.move(2, 2);
        await expect(tip).toBeHidden();
        const c = await reachable(id);
        if (!c) { await page.waitForTimeout(1_000); continue; }
        await page.mouse.move(c.x, c.y, { steps: 1 });
        if (!(await tip.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false))) continue;
        if ((await tip.locator('.mgv-tooltip-title').textContent()) === title(name)) return;
      }
      await expect(tip, `the ${name} (${id}) tooltip opens`).toBeVisible();
      await expect(tip.locator('.mgv-tooltip-title')).toHaveText(title(name));
    };
    const close = async () => {
      await tip.locator('.mgv-tooltip-close').click();
      await expect(tip).toBeHidden();
    };

    await request.post('/api/engines/active', { data: { id: all[0].id } });
    await page.goto(VIZ_URL);
    await page.locator('g.node').first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(4_000);

    for (const inst of [...all, all[0]]) {
      // Through the UI, as a user switches: the dropdown, not the API.
      const current = (await (await request.get('/api/engines')).json()).activeId;
      if (current !== inst.id) {
        await page.getByTitle('Switch active engine instance').click();
        await page.getByTestId(`engine-row-${inst.id}`).click();
        await expect.poll(async () => (await (await request.get('/api/engines')).json()).activeId,
          { message: `switched to ${inst.id}` }).toBe(inst.id);
      }

      const minted = await resolve(inst, MINTED);
      // The graph refetches on the switch: the node carries this engine's id.
      await expect.poll(() => page.locator('g.node').evaluateAll((els, id) =>
        els.some(e => (e as unknown as { __data__?: { id?: string } }).__data__?.id === id), minted.id),
      { message: `${inst.id}: ${MINTED} is in the graph under ${minted.id}`, timeout: 30_000 }).toBe(true);
      await page.waitForTimeout(2_000);   // the refetched layout settles

      await hoverOpen(minted.id, MINTED);
      await expect(tip.locator('.mgv-tooltip-loading'), `${inst.id}: ${MINTED} export resolves (no "Machine not found")`)
        .toHaveCount(0, { timeout: 15_000 });
      await expect.poll(() => tip.evaluate(t => t.querySelectorAll('g.tt-graph circle').length),
        { message: `${inst.id}: ${MINTED} shows its ${minted.events} events` }).toBe(minted.events);
      expect((await painted(page)).arcs, `${inst.id}: ${MINTED} declares ${minted.arcs} arcs`).toBe(minted.arcs);
      await close();

      await hoverOpen(MACHINE, MACHINE);
      await expect.poll(async () => (await painted(page)).arcs, { message: `${inst.id}: ${MACHINE} arcs after the switch`, timeout: 15_000 })
        .toBe(ARCS);
      await close();
      console.log(`  ✓ ${inst.id}: ${MINTED} as ${minted.id} — ${minted.events} events, ${minted.arcs} arcs; ${MACHINE} ${ARCS} arcs`);
    }
  });
});
