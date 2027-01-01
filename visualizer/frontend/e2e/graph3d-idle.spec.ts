import { test, expect, type Page } from '@playwright/test';
import { httpsUrl } from './https-url';

/**
 * The 3D machine graph stops rendering while idle (RealityEngine_Manager#504).
 *
 * 3d-force-graph renders every animation frame for its whole life; a visible
 * graph of 1605 machines kept about one CPU core busy with nothing changing,
 * even with Manager stopped. The view now pauses the loop once the layout
 * has settled, and resumes it on input and on every change.
 *
 * Frames are counted with three.js's own counter, renderer.info.render.frame,
 * read through the graph instance Graph3DView hangs on its container.
 */

const VIZ_URL = httpsUrl(process.env.VIZ_FRONTEND_URL ?? 'https://localhost:5173');

async function renderedFrames(page: Page): Promise<number> {
  return page.getByTestId('graph-3d').evaluate((el) => {
    const g = (el as unknown as { __graph3d?: { renderer(): { info: { render: { frame: number } } } } }).__graph3d;
    if (!g) throw new Error('Graph3DView exposes no graph on its container');
    return g.renderer().info.render.frame;
  });
}

/** Frames rendered over `ms` of wall time. */
async function framesOver(page: Page, ms: number): Promise<number> {
  const before = await renderedFrames(page);
  await page.waitForTimeout(ms);
  return (await renderedFrames(page)) - before;
}

test.describe('3D machine graph idles (#504)', () => {
  test('renders while settling, stops when idle, and renders again on input', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(VIZ_URL);
    await page.locator('g.node').first().waitFor({ timeout: 60_000 });
    await page.getByTestId('graph-3d-toggle').click();
    const host = page.getByTestId('graph-3d');
    await host.locator('canvas').waitFor({ timeout: 30_000 });

    // Settling: the layout runs, so frames are drawn.
    expect(await framesOver(page, 1_000), 'frames while the layout settles').toBeGreaterThan(0);

    // Once settled and idle for IDLE_RENDER_MS (3 s), no frame is drawn.
    await expect.poll(() => framesOver(page, 1_000), {
      message: 'the render loop pauses once the 3D graph is idle',
      timeout: 60_000,
      intervals: [500],
    }).toBe(0);
    expect(await framesOver(page, 3_000), 'no frames over 3 s of idle').toBe(0);

    // Input on the canvas resumes it (hover picking and orbit run in the loop).
    // Counted from before the input: headless Chromium's software GL draws
    // this scene at ~2 fps, so its frames land during the moves themselves,
    // and a window opened after them can see none (traced: resume at input,
    // pause 3 s after it). The counter accumulates, so a frame drawn while
    // awake still counts when read after the loop has paused again.
    const box = (await host.boundingBox())!;
    const beforeInput = await renderedFrames(page);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 20, { steps: 5 });
    await expect.poll(async () => (await renderedFrames(page)) - beforeInput, {
      message: 'frames after pointer input',
      timeout: 10_000,
      intervals: [100],
    }).toBeGreaterThan(0);

    // And it pauses again.
    await expect.poll(() => framesOver(page, 1_000), {
      message: 'the render loop pauses again after input stops',
      timeout: 15_000,
      intervals: [500],
    }).toBe(0);
  });
});
