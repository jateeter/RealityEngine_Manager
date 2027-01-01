# Manager Visualizer Frontend Guidance

This package is the React/Vite user interface for the integrated application.

- `src/App.tsx`, `src/api.ts`, and `src/store.ts` coordinate runtime state.
- `src/components/EngineSwitcher.tsx`, `MqttPanel.tsx`, `MachinePESourcesPanel.tsx`, and graph components are key integration views.
- `e2e/` contains Playwright workflows for Manager, PE Manager, and multi-engine parity.
  Four browser projects: `chromium`, `firefox` and `webkit` run the `*.spec.ts` specs through Playwright's
  `page`; `ladybird` runs `e2e/ladybird/*.ladybird.ts` through the `lb` fixture, a W3C WebDriver session on
  the `ladybird-driver` Ladybird ships (`e2e/ladybird/driver.ts`; Playwright cannot drive Ladybird). The
  driver comes from `LADYBIRD_DRIVER`, else `/Applications/Ladybird.app`, else `PATH`; without one the
  Ladybird specs are skipped with the reason. It trusts only the CA in `LADYBIRD_CA`, or `RE_HARNESS_TLS_CA`
  on the lane: Ladybird refuses `acceptInsecureCerts`. Ported so far: the Universe view UI test (#393).
  Run one browser with `npx playwright test --project=ladybird`.
- Treat `playwright-report/` and `test-results/` as generated artifacts unless explicitly requested.
- Run `npm run build` and targeted `npm run test:e2e` when UI behavior changes.

## Standing rules

The standing rules are in
`../../../RealityEngine_CI/docs/ENGINEERING_CONTRACT.md`, which is
authoritative. They are not listed or summarised here, so this file never
falls behind the contract. Read it before changing anything here.
