/**
 * node-tooltip-edges.spec.ts — a node's tooltip shows whole wherever the node
 * sits, in 2D and 3D (RealityEngine_Manager#248).
 *
 * #249 moved the tooltip onto <body> as a fixed panel placed in viewport
 * coordinates, and #252 kept it from growing across the pointer. Both were
 * covered by unit tests in jsdom, which does no layout; this measures what a
 * browser paints. For each viewport, a node is brought to each corner and each
 * edge midpoint of the graph and hovered, and the open panel must:
 *   - be portalled to <body>, so no graph container can clip it;
 *   - lie wholly inside the window;
 *   - not sit under the pointer (moving onto it must not dismiss it);
 *   - still be open once its sequences have loaded and it has re-placed
 *     itself (#252: at 1024×640 it used to close ~250 ms after opening).
 *
 * Both views fit the whole graph to the window once the layout cools, so the
 * outermost nodes then sit at the graph's edges: each test waits for that and
 * hovers the reachable node nearest each target. 2D reads node centres from
 * d3's datum on each <g class="node">; 3D projects them through the graph
 * instance Graph3DView hangs on its container.
 */

import { test, expect, type Page, type Locator } from '@playwright/test';

const VIZ_URL = process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173';
const TIP = '.mgv-tooltip';
/** How far inside the graph's box the targets sit. */
const INSET = 18;

type Pt = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

const VIEWPORTS = [
  { width: 1024, height: 640 },
  { width: 1600, height: 1000 },
];

/** The 4 corners and 4 edge midpoints of `b`, `INSET` inside it. */
function targets(b: Box): Array<{ name: string } & Pt> {
  const l = b.x + INSET, r = b.x + b.width - INSET;
  const t = b.y + INSET, bo = b.y + b.height - INSET;
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  return [
    { name: 'top-left', x: l, y: t },     { name: 'top', x: cx, y: t },
    { name: 'top-right', x: r, y: t },    { name: 'right', x: r, y: cy },
    { name: 'bottom-right', x: r, y: bo }, { name: 'bottom', x: cx, y: bo },
    { name: 'bottom-left', x: l, y: bo },  { name: 'left', x: l, y: cy },
  ];
}

/**
 * Each target moved toward the graph's centre until the graph itself is under
 * it, not a control drawn over the graph (the 3D toggle sits in the top-right
 * corner): a node beneath a button cannot be hovered by anyone.
 */
async function exposedTargets(page: Page, b: Box, surface: string) {
  return page.evaluate(([ts, b, surface]) => ts.map(t => {
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
    for (let k = 0; k <= 1; k += 0.02) {
      const x = t.x + (cx - t.x) * k, y = t.y + (cy - t.y) * k;
      const hit = document.elementFromPoint(x, y);
      if (hit && hit.closest(surface)) return { ...t, x, y };
    }
    return t;
  }), [targets(b), b, surface] as const);
}

/** Hover `at` until the node tooltip opens; `aim` re-reads the node's centre. */
async function hoverUntilOpen(page: Page, aim: () => Promise<Pt | null>): Promise<Pt> {
  const tip = page.locator(TIP);
  let p: Pt | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    p = await aim();
    expect(p, 'the node is still on screen').not.toBeNull();
    // Off the graph, the last panel must close: in 3D it used to stay open,
    // and the next hover then landed in a panel placed for the previous node.
    // 6 s, not the panel's 220 ms: headless Chromium draws the 3D graph in
    // software at ~3 fps, and a 220 ms timer there fires ~800 ms late.
    await page.mouse.move(2, 2);
    await expect(tip, 'the panel closes once the pointer leaves the graph').toBeHidden({ timeout: 6_000 });
    await page.mouse.move(p!.x, p!.y, { steps: 4 });
    if (await tip.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) return p!;
  }
  throw new Error(`no node tooltip opened at ${JSON.stringify(p)}`);
}

/** The four properties #248 asks of an open panel, measured after it settles. */
async function expectWhole(page: Page, tip: Locator, pointer: Pt, label: string) {
  // Its sequences load after it opens; it then grows and re-places itself.
  await expect(tip.locator('.mgv-tooltip-loading:not([role="alert"])'), `${label}: sequences load`)
    .toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(600);
  await expect(tip, `${label}: still open once it has grown (#252)`).toBeVisible();

  const m = await tip.evaluate(el => {
    const r = el.getBoundingClientRect();
    return {
      onBody: el.parentElement === document.body,
      position: getComputedStyle(el).position,
      box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      vw: window.innerWidth, vh: window.innerHeight,
    };
  });
  const where = `${label}: panel ${JSON.stringify(m.box)} in ${m.vw}×${m.vh}, pointer ${pointer.x.toFixed(0)},${pointer.y.toFixed(0)}`;
  expect(m.onBody, `${where} — portalled to <body>`).toBe(true);
  expect(m.position, where).toBe('fixed');
  expect(m.box.left, where).toBeGreaterThanOrEqual(0);
  expect(m.box.top, where).toBeGreaterThanOrEqual(0);
  expect(m.box.right, where).toBeLessThanOrEqual(m.vw);
  expect(m.box.bottom, where).toBeLessThanOrEqual(m.vh);
  const under = pointer.x >= m.box.left && pointer.x <= m.box.right
    && pointer.y >= m.box.top && pointer.y <= m.box.bottom;
  expect(under, `${where} — not under the pointer`).toBe(false);
  console.log(`  ✓ ${label}: panel ${Math.round(m.box.right - m.box.left)}×${Math.round(m.box.bottom - m.box.top)} at ${Math.round(m.box.left)},${Math.round(m.box.top)}`);
}

for (const vp of VIEWPORTS) {
  test.describe(`node tooltips at ${vp.width}×${vp.height} (#248)`, () => {
    test.use({ viewport: vp });

    test('2D: the node nearest each corner and edge shows its whole tooltip', async ({ page }) => {
      test.setTimeout(180_000);
      await page.goto(VIZ_URL);
      const svg = page.getByTestId('machine-graph');
      await page.locator('g.node').first().waitFor({ timeout: 60_000 });
      const box = (await svg.boundingBox())!;
      const tip = page.locator(TIP);

      // Every node's screen centre, keyed by its d3 datum id.
      const centres = () => page.locator('g.node').evaluateAll(els => els.flatMap(e => {
        const id = (e as unknown as { __data__?: { id?: string } }).__data__?.id;
        const r = e.getBoundingClientRect();
        return id && r.width ? [{ id, x: r.x + r.width / 2, y: r.y + r.height / 2 }] : [];
      }));
      // The layout fits the whole graph to the view once it cools, so its
      // outermost nodes then sit at the edges. Wait for that: two reads 500 ms
      // apart that agree on every node.
      await expect.poll(async () => {
        const a = await centres(); await page.waitForTimeout(500); const b = await centres();
        const at = new Map(a.map(p => [p.id, p]));
        return b.length ? Math.max(...b.map(p => { const q = at.get(p.id); return q ? Math.hypot(p.x - q.x, p.y - q.y) : Infinity; })) : Infinity;
      }, { message: 'the 2D layout comes to rest', timeout: 60_000, intervals: [500] }).toBeLessThan(0.5);

      for (const t of await exposedTargets(page, box, '[data-testid="machine-graph"]')) {
        // The nearest node the pointer can actually reach: inside the graph,
        // and not under a control or another node.
        const reachable = await page.evaluate(ps => ps.filter(p => {
          const hit = document.elementFromPoint(p.x, p.y)?.closest('g.node');
          return (hit as unknown as { __data__?: { id?: string } } | null)?.__data__?.id === p.id;
        }), (await centres()).filter(p =>
          p.x > box.x && p.y > box.y && p.x < box.x + box.width && p.y < box.y + box.height));
        expect(reachable.length, 'nodes the pointer can reach').toBeGreaterThan(0);
        const near = reachable.reduce((a, p) => (Math.hypot(p.x - t.x, p.y - t.y) < Math.hypot(a.x - t.x, a.y - t.y) ? p : a));
        const pointer = await hoverUntilOpen(page, async () =>
          (await centres()).find(p => p.id === near.id) ?? null);
        const dist = Math.hypot(pointer.x - t.x, pointer.y - t.y);
        await expectWhole(page, tip, pointer, `2D ${t.name} (${near.id}, ${dist.toFixed(0)}px from target)`);
      }
    });

    test('3D: the node nearest each corner and edge shows its whole tooltip', async ({ page }) => {
      test.setTimeout(180_000);
      await page.goto(VIZ_URL);
      await page.locator('g.node').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('graph-3d-toggle').click();
      const host = page.getByTestId('graph-3d');
      await host.locator('canvas').waitFor({ timeout: 30_000 });
      await page.waitForTimeout(6_000);   // let the 3D layout settle

      const box = (await host.boundingBox())!;
      const canvas = (await host.locator('canvas').boundingBox())!;
      // #248's 3D half: the canvas is its container's size, not the window's.
      expect(Math.abs(canvas.width - box.width), 'canvas width = container width').toBeLessThanOrEqual(1);
      expect(Math.abs(canvas.height - box.height), 'canvas height = container height').toBeLessThanOrEqual(1);

      // Every node's screen centre, through the instance on the container.
      const project = () => host.evaluate(el => {
        const g = (el as unknown as { __graph3d?: {
          graphData(): { nodes: Array<{ id: string; x?: number; y?: number; z?: number }> };
          graph2ScreenCoords(x: number, y: number, z: number): { x: number; y: number };
        } }).__graph3d;
        if (!g) return null;
        const c = el.querySelector('canvas')!.getBoundingClientRect();
        return g.graphData().nodes
          .filter(n => n.x !== undefined)
          .map(n => { const s = g.graph2ScreenCoords(n.x!, n.y!, n.z!); return { id: n.id, x: c.x + s.x, y: c.y + s.y }; });
      });
      expect(await project(), 'Graph3DView exposes its graph on the container').not.toBeNull();

      const tip = page.locator(TIP);
      for (const t of await exposedTargets(page, box, '[data-testid="graph-3d"] canvas')) {
        const pts = (await project())!.filter(p =>
          p.x > box.x + 4 && p.y > box.y + 4 && p.x < box.x + box.width - 4 && p.y < box.y + box.height - 4);
        expect(pts.length, 'nodes on screen').toBeGreaterThan(0);
        const near = pts.reduce((a, p) => (Math.hypot(p.x - t.x, p.y - t.y) < Math.hypot(a.x - t.x, a.y - t.y) ? p : a));
        const pointer = await hoverUntilOpen(page, async () =>
          (await project())!.find(p => p.id === near.id) ?? null);
        const dist = Math.hypot(pointer.x - t.x, pointer.y - t.y);
        await expectWhole(page, tip, pointer, `3D ${t.name} (${near.id}, ${dist.toFixed(0)}px from target)`);
      }
    });
  });
}
