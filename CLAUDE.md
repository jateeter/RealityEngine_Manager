# RealityEngine_Manager Guidance

Last reviewed: 2026-11-06

See `/Users/johnt/workspace/GitHub/CLAUDE.md` for the integrated application map. Update both this file and the root map when Manager ownership of runtime surfaces, PE behavior, or integration paths changes.

## Role

This repo contains the user-facing Manager application and the TypeScript Perception Engine implementation.

The TypeScript Perception Engine is a **non-voting conformance follower** (owner, 2026-11-06;
`RealityEngine_CI/docs/QUORUM_CONTRACT.md`), the only one since Rust and Go became voters
(owner, 2026-12-09, RealityEngine_CI#839): it implements the PE surface, is measured against what
the five voters (C++, LSP, Scala, Rust, Go) agree on, and never votes.
This repo has no TypeScript RE.

**It is bound only to Manager** (owner, 2026-11-22):

1. It follows Manager's lead first. Manager's observation, manual testing and validation needs set its direction.
2. It is measured against the voters second: its verdicts are reported against the voters' agreement.
3. A deviation does not block a release automatically. The owner decides each one case by case, and the decision is recorded on the deviation's issue and in the release notes.

Per-window RE/PE routing and secure MCP companion: [docs/PER_WINDOW_ENGINE_BINDING.md](docs/PER_WINDOW_ENGINE_BINDING.md). Windows select locally through URL/sessionStorage; legacy global REST selection remains for unbound clients.

## Codebase Map

- `visualizer/backend/src/`: Express backend, instance registry client, runtime proxying, audit logging, WebSocket bridge, and MQTT proxy endpoints.
- `visualizer/backend/src/corpus.ts`: machine-corpus catalog (`GET /api/corpus/tree`) and domain-scoped load orchestration (`POST /api/corpus/load`) for the Load Machines modal. The catalog root is `MACHINES_CATALOG_DIR` (else `MACHINES_DIR`), plus colon-separated `MACHINES_CATALOG_EXTRA_DIRS`; startUniverse.sh passes the full corpus and localAIStack's `data/machines`, because `MACHINES_DIR` is the bounded corpus the engines boot (#256). Every load path (`POST /api/corpus/load`, `POST /api/machines`, `POST /api/machines/json/import`) interns the loaded machines' test sequences as `test` sources on the PE paired with each RE it reached; a corpus load opts out with `bootstrapPeSources: false` (#304). Backend unit tests run with `npm test` (vitest).
- `visualizer/backend/src/instantiation/`: the workflow instantiation component (RealityEngine_Manager#323; localAssetStorageStack ROADMAP phase 9; `docs/INSTANTIATION.md`). With `INSTANTIATION_ENABLED=true` it runs each step of a lifecycle frame as a clone: resume, clone, lanes, agent, then recycle and capture, park or close. The successor comes from the template's `document-workflow-handoff` interconnections, and a full pool queues FIFO. Agents run behind `AgentDriver`: `simulated`, `openclaw` (`openclaw.ts`), and `a2a` (`a2a.ts`, dispatching per-clone assistants to `localLangChainStack` over A2A v1.0 with T15 scope enforcement, GOV-R21/GOV-R27).
- `visualizer/backend/src/klines/`: the K-line panel's backend (#372, `docs/KLINE_PANEL.md`). It reads and switches each instance's two halves through the engines' own controls, computes histograms over records, writes the K-line archive to CI's contract, and runs capture windows and re-runs persisted in `$KLINE_PANEL_STATE`. A re-run recomputes over records and never drives an engine (owner, 2026-11-27).
- `visualizer/backend/src/localai/` and `visualizer/frontend/src/localai/`: the localAI panel (#298, `docs/LOCALAI_PANEL.md`), the Perception view's localAI tab. It shows localAIStack's RAG collections, with list, add, remove and a read-only Inspect, its agent graph, with a turn and its tool calls, and the OpenClaw gateway's agents with the machine each follows. localAI is resolved from the instance registry's `services.localai_api`; it is per universe, not per engine.
- `visualizer/frontend/src/`: React/Vite Visualizer, engine switcher, graph views, MQTT controls, machine views, and PE Manager UI.
  Three top-level views, Machines (`RealityEnginePanelView`, with the machine graph), Perception (`PerceptualEngineView`) and K-lines (`klines/KlinePanelView`, #372), switched by `components/ViewNav.tsx` at the upper left of each header; there is no Interconnection view and no back button (#306). A change to the engines' machine set calls the store's `notifyMachinesChanged()`, which the 2D and 3D graphs refetch on, and the backend's `invalidateMachines()` drops the machine and machine-graph caches (#307).
  The engine dropdown (`EngineSwitcher`) lists every instance the instance registry holds, with runtime, role and status; one not running is listed but cannot be made active (#390). `klines/panel.ts` `VOTERS` is the voting set, five since RealityEngine_CI#839. Visualizer Settings adds or stops a Rust or Go voter (they have no `start.sh`, so CI's hook is their launcher; the stop list is keyed on runtime, not role) through `POST /api/engines/instances` / `DELETE /api/engines/instances/:id`, which run RealityEngine_CI's launch hook `scripts/engine-instance.sh` (`visualizer/backend/src/engineLaunch.ts`; `RE_CI_DIR` overrides the sibling checkout): Manager builds and spawns nothing. Its Agentic workflow section (RealityEngine_CI#972, option A C2) sets which K-lines are framed, none unless selected (owner, 2026-12-04): a machine and optional sequence list applied to every PE through `PUT /api/frame-starter/select` (`frameSelect` on each PE's `PATCH /api/config`, read back), and each PE's frame starter, `off`, `self`, `oracle` or `delegate` with its oracle, through `GET /api/frame-starter` and `PUT /api/frame-starter/:id` (`visualizer/backend/src/klines/frameStarter.ts`): the PE holds the role, Manager writes it through the PE's `PATCH /api/config`, reads it back from `/api/frames/started` and shows the PE's refusal as given; a PE without the starter is `unsupported`. Its AAuth verification section (RealityEngine_CI `docs/AAUTH_PROFILE.md` § 5.5) holds the runtime verification policy (`signatureWindowSeconds` in [1, 3600], `requireNonce`, `requireAlg`; boot value from `RE_AAUTH_*`) at `GET`/`PUT /api/aauth/verification-policy` (`visualizer/backend/src/aauth/verificationPolicy.ts`) and pushes it to each suite verifier's `PUT /aauth/verification-policy`: the lifecycle from `LIFECYCLE_URL` + `LIFECYCLE_AAUTH_POLICY_TOKEN_FILE`, others from `AAUTH_VERIFIERS_FILE`. A verifier is `applied` only when it reads back the policy in force, otherwise `stale`; every GET re-reads. Its Machines section is a select-many of the active engine's machine registry that drives every visualization: the selection is kept per instance in the store (`machineSelections`, `src/machineSelection.ts`, persisted in localStorage), empty means every machine, `api.getMachines()` and each `/api/machine-graph` reader narrow through it, and a change bumps `machinesVersion` so every view refetches.
- `visualizer/frontend/e2e/`: Playwright UI and multi-engine parity tests.
- `perception-engine/backend/src/`: TypeScript PE implementation. Corpus bootstrap interns sources without starting an automatic push driver (#398); `PE_SOURCE_BOOTSTRAP` controls boot interning, while explicit pushes or auto-start drive the run.
- `perception-engine/backend/src/integrations/`: source adapter pipeline, adapter registry, ACP/OpenClaw, OpenAI, Ollama, HealthKit, and CareKit adapters.
- `perception-engine/backend/src/dispatch/`: ledger-backed dispatch records and types.
- `perception-engine/backend/src/triggers/`: trigger dispatch and envelope construction.
- `perception-engine/frontend/src/`: PE-facing management frontend.
- `docs/`: Manager, Visualizer, and PE docs/API references.

## Key Commands

```bash
./start.sh --re http://localhost:5101 --pe http://localhost:5100 --no-seed
./stop.sh
cd visualizer/backend && npm run build
cd visualizer/frontend && npm run build && npm run test:e2e -- --project=chromium --workers=1
cd perception-engine/backend && npm run build && npm run typecheck && npm test
cd perception-engine/frontend && npm run build
```

## Runtime Contract

- Manager must keep active RE and PE endpoints aligned when engine selection changes.
- Backend should read `RE_REGISTRY_URL` for multi-engine runtime state.
- PE integration config should come from `INTEGRATIONS_CONFIG`.
- OpenClaw source mapping should use `ACP_COMPLETION_SOURCE_MAPPING_ID=acp-openclaw-completion`.
- Use `VIZ_RATE_LIMIT_MAX` and `VIZ_MACHINES_RATE_LIMIT_MAX` for high-volume e2e runs.

## LSP Support

Use TypeScript language server in each Node/React subproject. Open the relevant subproject root for local `tsconfig` context. Use ESLint where configured, CSS/HTML support for frontend work, JSON schema support for config/API captures, and markdown LSP for docs.

## Editing Rules

- The Playwright report and test-results directories are generated artifacts. They may be staged only when the user explicitly asks.
- Treat `perception-engine/backend/src/dispatch` as an audit surface; ledger changes need tests.
- Treat `perception-engine/backend/src/integrations` (including K2 A2A routes, `docs/A2A_FRAMEWORK.md`) and `src/triggers` as cross-system contract code.
- Keep frontend API helpers aligned with backend proxy additions.

## Lane TLS

With `RE_TLS_*` set (RealityEngine_CI#668, this repo's #327):
- **The TypeScript PE** serves TLS 1.3 with mTLS, with the HealthKit device
  routes open, exactly as the engines' PEs.
- **The Visualizer backend** serves server TLS only, because the browser reaches it.
- **The Vite frontend** serves TLS 1.3 with the lane certificate and proxies
  to the backend over `https`.
- **Their calls to internal peers** go over mTLS with the lane CA.

With them unset, nothing changes, and `TLS_CERT_PATH` / `CA_CERT_PATH` (the
proxied pair) keep working. The contract is
`RealityEngine_CI/docs/TRANSPORT_SECURITY.md`. The code is `src/laneTls.ts`,
one identical file in `perception-engine/backend` and `visualizer/backend`,
each pinned by its `__tests__/laneTls.test.ts`.

## Standing rules

The standing rules are in
`../RealityEngine_CI/docs/ENGINEERING_CONTRACT.md`, which is
authoritative. They are not listed or summarised here, so this file never
falls behind the contract. Read it before changing anything here.
