# Per-window RE/PE binding (Manager #494, V0.0.4)

Each Manager browser window chooses an exact registry instance through
`?instance=<id>` and mirrors it in sessionStorage. The title and header show the
bound ID/runtime, and the switcher offers an explicit open-in-new-window link.
Switching changes this window only; it does not POST the legacy global selection.
Back/forward and reload preserve the URL binding. Invalid/unknown/stopped selections
stay unavailable rather than selecting another engine silently.

All engine-facing axios helpers and direct fetches send `X-RE-Instance`, including
PE/config/Source requests. The backend's shared binding resolver chooses the RE and
paired PE in one request context. Universe inventory and explicit instance probes
remain accessible when the current selection is unavailable. The legacy unbound
REST client and `/api/engines/active` behavior remain for compatibility; they are not
used to switch a bound window. Instance headers are routing, not authorization.

WebSockets use current-origin `/ws?instance=<id>`. The backend opens one SSE upstream
per viewed instance, reference-counts viewers, closes it after the last viewer, and
fences callbacks from replaced connections. A global default change affects only
unbound viewers. A nonempty registry snapshot removing an instance, or a stopped tombstone, closes its stream;
universe change notifications still reach unavailable windows. Use
`GET /api/engine-streams` for viewer counts, not as a control surface.

Graph layouts and selected machines use separate localStorage keys per instance.
Theme and domain-tree visibility remain shared preferences. Superseded HTTP responses
and foreign step frames are rejected. The layout callback retains its original
instance key so a late unmount cannot overwrite the next engine's layout.

For third-party/agent access, use the dedicated secure Manager MCP profile in
RealityEngine_CI `docs/MANAGER_MCP.md`: certificate capability allowlists, exact
instances, ACS/mutation gates and durable ingress/prepared/outcome auditing. Existing
Manager browser REST must remain on the private operator boundary; exposing it
would bypass the MCP capabilities. The companion gateway does not turn routing
headers into authentication.

## Verification and operations

Backend and frontend Vitest suites cover resolver/routing, reference counts, URL
storage and local switching. The CI on-demand
`scripts/test-manager-window-binding.py` starts provenance-verified native C++, LSP
and Scala RE/PE pairs, a fixture registry, Manager and the secure MCP companion. Its
Playwright test creates two independent browser contexts plus a same-instance twin;
checks header and step isolation, switching, persistence, stream refcounts, actual
native stop, registry removal and legacy unbound REST. MCP tests use actual mTLS and
signed Guardian consult, an observer capability and distinct approver certificate.
This is synthetic workflow proof, not production or physical-equipment qualification.

The fixture uses free loopback ports, task-owned state and PKI, no shared engine
mutation, no dependency installation and no global trust changes. Coordinate its
live window with other host operators first. `VIZ_BIND_HOST=127.0.0.1` restricts the
backend fixture listener; ordinary deployment binding remains unchanged. Configure
`VIZ_BACKEND_URL` and `VIZ_FRONTEND_PORT` for the frontend proxy; a TLS lane refuses a
plaintext backend override. Preserve failed run logs and record the exact source
commits and native artifact hashes in acceptance evidence.

## Empty-registry continuity decision (review of a00debf)

The guard from commit `a00debf` is retained. A bare `{instances: []}` can be a
transient/stale registry write, so it preserves the last known list and active
legacy default, just like an outage. It does not prove authoritative deletion.
Nonempty replacement lists still remove missing IDs and stopped tombstones refuse
routing/close their streams. To represent the last instance stopping, publish its
stopped tombstone; an empty list alone will not clear cached inventory. Explicit
bindings never fall back to another instance. `registrySnapshot.test.ts` covers
empty/missing/malformed snapshots, partial removal and stopped tombstones.
