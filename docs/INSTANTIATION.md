# Workflow instantiation

Manager's workflow instantiation component (RealityEngine_Manager#323;
localAssetStorageStack ROADMAP phase 9). It runs every step of a document
workflow as a clone of a template machine, for the frames held by the
localAssetStorageStack lifecycle service.

The continuation rules are in RealityEngine_CI `docs/CONTINUATIONS_APPROVAL_CHAIN.md`
(authoritative). The clone routes are in `SURFACE_SPEC.md`, "Cloneable machines".

## What it does

It reads the lifecycle's open frames (`GET /frames?status=open`) every
`INSTANTIATION_POLL_MS`. For each frame waiting on the engine side, it runs one
step.

**Prologue.**
1. Probe-clone `next` on its engine instance (this finds a full pool before the
   one-shot resume).
2. Resume the frame's current continuation. The lifecycle checks the
   generation, the pin, and that the engine still carries the template; a
   failure takes the escape path.
3. Hand the clone to the lifecycle (`POST /frames/:id/clones`), which allocates
   the frame's lanes in the clone's reserved cells.
4. Dispatch the step's agent.

**Epilogue.**
1. Name the successor from the template machine's own `document-workflow-handoff`
   interconnections, choosing the one for the frame's asset type (owner,
   2026-11-09). The signal (the frame's lanes) and the continuation pass on to
   that next clone.
2. Recycle the clone with its generation, and free its lanes.
3. Then do one of three things:
   - capture the successor;
   - park it for a reviewer, if the agent asked for review;
   - if there is no successor, close the frame. Termination closes the workflow
     head.

**A failed agent turn** (#346) is retried within the step, with the same clone
and capability, `INSTANTIATION_AGENT_RETRIES` times after a backoff that
doubles from `INSTANTIATION_AGENT_RETRY_BACKOFF_MS`. When the retries are
spent, the clone is recycled, its lanes are freed, and the step is reported to
the lifecycle (`POST /frames/:id/continuations/:k/fail`, with the reason and the
attempts). The lifecycle parks a re-run of the same step for the case's author,
under a `step-failed` receipt. The frame is never left open and silent: before
#346 the clone was recycled and the frame waited for nothing. Retries show in
`/api/instantiation/status` (`retries`, `counts.retried`) and as
`re_instantiation_agent_retries_total`.

A step a person resumed (a reviewer's approve) runs the same way. Its agent
capability comes from `POST /frames/:id/continuations/:k/capability`, which
issues it once.

- **A full pool** (`clone.maxActive`, or no free block) queues the step, first in
  first out. The pool is found before any one-shot resume or capability is spent.
- **A restart** picks up from the frames where they stand. The envelope is
  deterministic per frame and generation, so a retried clone is the same clone.

## The agent dispatch pattern (phase 8 follows it)

Agents run behind `AgentDriver` (`visualizer/backend/src/instantiation/agents.ts`).
The simulated agent sets the pattern that per-clone OpenClaw agents follow
(localOpenClawStack#91):

1. It is handed the assetID (the frame), the step's capability and scopes, and
   the clone it runs beside. Nothing else.
2. It reads its frame with the capability (`GET /frames/:id`).
3. It reads documents only through the lifecycle's `/pod` proxy. It writes one
   only with `pod:write`, under the pinned ETag.
4. It writes its result to the frame (`PUT /frames/:id/return`).
5. It answers whether the step needs an independent review. It never resumes,
   captures, approves or closes anything; those belong to the dispatcher and
   to people.

## Per-clone A2A agents (`INSTANTIATION_AGENT=a2a`)

`visualizer/backend/src/instantiation/a2a.ts` (RealityEngine_CI#841, re-a2a-v0.1). This is the step agent that startUniverse `--assets` and the release install deploy.
- **The agent is derived from the clone:** the driver reads the clone from its engine (`GET /api/machines/:cloneId`) and creates an assistant with it (`POST /assistants` with `machine`). localLangChainStack derives the runtime-neutral behavior, as localOpenClawStack derives an OpenClaw agent, and answers the `behaviorId`. Nothing names a behavior.
- **The message:** `SendMessage` on `/assistants/:id/a2a`, carrying the frame profile (§ 6.3):
  - `dispatch.instanceUuid` is the engine instance's `instance_uuid` from the instance registry; an instance without one fails the step;
  - `dispatchId` is the clone's envelope;
  - `skill` is the derived behavior;
  - the frame and continuation are copied from the lifecycle, `generation` included.
  The capability goes in `Authorization` only.
- **The return:** the task's § 6.4 `return` data part. Its `echo` must equal the frame identity sent, compared canonically; otherwise the step fails and writes nothing. `fail` fails the step. `park` asks for review. The return is written to the frame, which carries it back to the engines as a Source.
- **The assistant** is deleted after the turn, on failure too.

## Per-clone OpenClaw agents (`INSTANTIATION_AGENT=openclaw`)

`visualizer/backend/src/instantiation/openclaw.ts` (localAssetStorageStack ROADMAP phase 8, localOpenClawStack#91):
- **The agent:** a copy of the template machine's OpenClaw agent, loaded for the step's clone and unloaded before the clone is recycled. This follows the owner's decision of 2026-11-06.
- **Load and unload:** localOpenClawStack's `scripts/clone-agents.mjs` does both. Every call goes through one FIFO queue, so two steps never interleave their `openclaw.json` edits.
- **Unload order:** the config entry first; then wait until the gateway no longer lists the agent; then purge its workspace and state.
- **Hooks:**
  - the prologue (the driver) reads the frame and its documents with the step's capability;
  - the agent gets the documents in its turn (`/v1/chat/completions`, model `openclaw/<agentId>`) and answers JSON;
  - the epilogue writes the return: the response, the parsed answer, and each document's revision and pin check.
- **What the agent can't do:** it never holds the capability. Its only tool is `session_status`, set by localOpenClawStack, so it reaches nothing outside its frame.
- **Review:** as with the simulated agent, the step asks for review until the frame has been approved once. The agent's recommendation is recorded, not obeyed.
- **A failed turn** still unloads and purges the agent, and writes no return.

## Configuration

| Variable | |
|---|---|
| `INSTANTIATION_ENABLED` | `true` runs the component. The routes below are served either way. |
| `LIFECYCLE_URL` | The lifecycle service, for example `https://lifecycle:8443/`. |
| `LIFECYCLE_ENGINE_TOKEN`, `LIFECYCLE_ENGINE_TOKEN_FILE` | The lifecycle's `engine` service token. |
| `INSTANTIATION_POLL_MS` | Default 2000. |
| `INSTANTIATION_AGENT` | `simulated` (default), `openclaw` or `a2a`. |
| `INSTANTIATION_A2A_URL` | localLangChainStack's base, for `a2a` (also `A2A_BASE_URL`, `LANGCHAIN_A2A_URL`). |
| `INSTANTIATION_AGENT_RETRIES` | Retries of a failed agent turn within its step. Default 2; `0` fails the step on the first failure. |
| `INSTANTIATION_AGENT_RETRY_BACKOFF_MS` | The first retry's backoff, doubled for each after it. Default 5000. |
| `INSTANTIATION_OPENCLAW_URL` | The gateway's http(s) base. Defaults to `OPENCLAW_GATEWAY_URL` (the PE's ACP `ws(s)` URL) in its http(s) form. |
| `INSTANTIATION_OPENCLAW_TOKEN`, `INSTANTIATION_OPENCLAW_TOKEN_FILE` | The gateway token. Defaults to `OPENCLAW_GATEWAY_TOKEN`. |
| `OPENCLAW_CLONE_AGENTS` | Path to localOpenClawStack's `scripts/clone-agents.mjs`. |
| `OPENCLAW_STATE_DIR`, `OPENCLAW_HOME_DIR` | Passed to the CLI: the gateway's state directory on this machine, and as the gateway sees it. |
| `RE_REGISTRY_URL` | The instance registry the engine instances come from. |

Every call is lane TLS: the backend's axios carries the lane's mTLS agent.

## Routes

| Route | |
|---|---|
| `GET /api/instantiation/status` | The queue, running and live clones, and step outcomes. |
| `GET /api/instantiation/metrics` | Prometheus lines (RealityEngine_CI#723). From each running engine instance's own `GET /api/engine/clones`, read at scrape time: `re_instantiation_live_clones{engine,template}`, `re_instantiation_pool_use{engine}` (of the 1024 blocks), `re_instantiation_band_read{engine}`. A clone made through the clone route outside a workflow step counts too. From the component, when enabled: `re_instantiation_queue_depth`, `re_instantiation_step_clones{engine,template}`, `re_instantiation_steps_total{outcome}`. |
| `GET /api/engine/:id/clones` | Passed through to the named engine instance, resolved from the instance registry. |
| `POST /api/engine/:id/clone/machine/:machineId?asset=&envelope=` | As above. |
| `POST /api/engine/:id/recycle/machine/:cloneId?generation=` | As above. |
