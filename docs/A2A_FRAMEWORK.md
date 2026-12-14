> Authority: RealityEngine_CI `docs/A2A_FRAMEWORK_SPEC.md`, version
> `re-a2a-v0.1`. Where this document and the specification differ, the
> specification wins, and the difference is a defect here.

# RealityEngine_Manager TypeScript PE A2A Framework Resolution

- **Pinned Versions:** `re-a2a-v0.1` | A2A `1.0.1` | OWASP ACS `0.1.5` | RFC 8785 JCS
- **Specification Tag:** [re-a2a-v0.1](https://github.com/jateeter/RealityEngine_CI/blob/re-a2a-v0.1/docs/A2A_FRAMEWORK_SPEC.md)
- **Conformance Verification:** `python3 ../RealityEngine_CI/conformance/a2a/harness/driver.py --pe-url <pe_url>`

## In-Process Interface Mapping (§ 3)
- **Agent directory (`resolve`):** `A2AService.loadDirectory` & `resolveAgent` in `perception-engine/backend/src/integrations/a2aFramework.ts` reading `a2a.agents`, `a2aAgents`, and `integrations[]` from `RE_A2A_DIRECTORY_PATH` (fallback `INTEGRATIONS_CONFIG` / `config/integrations.json`).
- **Outbound dispatch & boundary mTLS (`dispatchA2a`):** `A2AService.dispatchA2a` evaluates `steps/agentTrigger` (parking on `ask`), sends JSON-RPC `message/send` with deterministic `messageId` over TLS 1.3 mTLS (`laneTls.agentFor` + `RE_TLS_*`, failing closed with `tls_profile_violation` on plaintext HTTP when `RE_TLS=on` or `mtls=true`), maps task states (`delivered`/`parked`/`failed`), and records K8 audit entries.
- **Ingress & JSON-RPC handler (`accept`):** `A2AService.handleRpc` (`SendMessage`/`GetTask`/`CancelTask` aliases, K3 §6.5 frame profile validation, `steps/memoryStore` commit gating), `agentCard`, `statusJson` (exposing `directory.agents`, `telemetry`, `agbom`), `listAsks`, and `resolveAsk` mounted in `perception-engine/backend/src/server.ts`.
- **Governance & MCP hooks (`decide`, `wrapMcpCall`):** `validatePolicy` / `evaluatePolicy` (`re-a2a-policy-v0.1` fail-closed table evaluator, replay cache, forbidden field checks, `modify_unsupported` / `modify_immutable_field_refused`, plus `protocols/MCP/*` hooks enforced via `A2AService.wrapMcpCall`).
- **Manager Asks UI (K14):** Visualizer backend proxies `GET /api/pe/integrations/a2a/status`, `GET /api/pe/integrations/a2a/asks`, and `POST /api/pe/integrations/a2a/asks/:id` in `visualizer/backend/src/server.ts`; frontend `A2AAsksPanel` in `visualizer/frontend/src/components/A2AAsksPanel.tsx` (tab in `PerceptualEngineView`) lists asks, status/AgBOM telemetry, and enforces distinct-approver Approve/Deny resolution.
- **Audit (`open`/`append`/`seal` + verdict sign):** `deriveSessionKey`, `buildAuditChain`, `verifyAuditChain`, and `signInstanceVerdict` / `verifyInstanceVerdict` using `node:crypto` SHA-256, RFC 5869 HKDF-SHA256, HMAC-SHA256, and `timingSafeEqual`.
- **Dispatch ledger status transitions:** `Ledger.update` (`PATCH /api/dispatch/records/:id`) supports `parked` and `unparked` dispositions triggered by `ask` and `POST /api/integrations/a2a/asks/:id`.

## Recorded Deviations (if any)
- None.
