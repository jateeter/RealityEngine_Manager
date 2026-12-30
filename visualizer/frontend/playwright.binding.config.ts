/** Targeted #494 live acceptance; the harness owns services and fixture trust. */
import { defineConfig, devices } from '@playwright/test';
import { laneTlsUse } from './e2e/lane-tls';
const frontend = process.env.VIZ_FRONTEND_URL;
const spki = process.env.MANAGER_TEST_BROWSER_SPKI;
if (!frontend || !spki) throw new Error('The live binding harness must provide frontend URL and exact scratch certificate SPKI');
export default defineConfig({
  testDir: './e2e', testMatch: 'window-engine-binding.spec.ts', workers: 1, retries: 0, timeout: 120000,
  outputDir: 'output/playwright/window-binding', reporter: [['list'], ['json', { outputFile: 'output/playwright/window-binding/results.json' }]],
  use: { baseURL: frontend, ...laneTlsUse([frontend, process.env.MANAGER_BINDING_FIXTURE_URL!]), trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium-binding', use: { ...devices['Desktop Chrome'], channel: 'chrome',
    // Exact fixture public-key pin only; no global trust-store or blanket verification change.
    launchOptions: { args: [`--ignore-certificate-errors-spki-list=${spki}`] } } }],
});
