import { test as base } from '@playwright/test';
import { LadybirdSession, ladybirdDriverPath } from './driver';

/**
 * `lb`: a Ladybird WebDriver session per test, in place of Playwright's `page`.
 * The `request` fixture is Playwright's own and keeps the lane TLS the config
 * gives it, so a spec reads the instance registry exactly as the other three
 * browsers' specs do.
 *
 * No ladybird-driver on this host: the test is skipped, with the reason, and
 * reported as skipped.
 */
const LAUNCH_ALLOWANCE_MS = 30_000;

export const test = base.extend<{ lb: LadybirdSession }>({
  lb: async ({}, use, testInfo) => {
    const driver = ladybirdDriverPath();
    testInfo.skip(!driver, 'ladybird-driver not found: set LADYBIRD_DRIVER or install Ladybird.app');
    // Playwright launches its three browsers outside the test's time budget;
    // this fixture launches Ladybird inside it, so the launch gets its own
    // allowance and the test body keeps the same budget as the others.
    const launchStarted = Date.now();
    testInfo.setTimeout(testInfo.timeout + LAUNCH_ALLOWANCE_MS);
    const session = await LadybirdSession.start(driver!);
    testInfo.annotations.push({ type: 'ladybird-launch-ms', description: String(Date.now() - launchStarted) });
    testInfo.annotations.push({ type: 'ladybird', description: session.browserVersion });
    try {
      await use(session);
    } finally {
      try {
        if (testInfo.status !== testInfo.expectedStatus) {
          // Bounded like every command, so a stuck driver cannot keep close() from running.
          const shot = testInfo.outputPath('ladybird-failed.png');
          await session.screenshot(shot).then(
            () => testInfo.attachments.push({ name: 'screenshot', path: shot, contentType: 'image/png' }),
            () => undefined,
          );
          await testInfo.attach('ladybird-driver.log', { body: session.log(), contentType: 'text/plain' });
        }
      } finally {
        await session.close();
      }
    }
  },
});

export { expect } from '@playwright/test';
