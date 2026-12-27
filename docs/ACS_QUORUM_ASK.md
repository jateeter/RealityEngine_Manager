# Engine-signed ASK in the Guardian

SURFACE_SPEC 1.7.0 keeps an engine's signed verdict binary: an `ask` policy
decision returns `verdict: deny`. The engine also returns `disposition` and
`ruleId`, bound by the signed `chainHash` over the vote ID, hook, disposition
and rule ID. All five implementations use that shape.

The Manager orchestrator verifies the signature and the binding before using
those policy fields. Five verified ASK decisions produce an ASK through the
existing Guardian disposition engine. The pending request still requires an
approver distinct from its preparer. Approval is single-use. An ASK/DENY
split is denied even when every binary verdict is `deny`; a changed hook,
disposition or rule ID is unverified and denied.

The signed six-member payload and the engine route are unchanged. Manager
does not infer an ASK from a binary denial or sign a verdict for an engine.

Verification: `visualizer/backend` build and all 157 tests pass. The eight
new cases include the pending ASK, distinct approver, repeat resolution,
binding mismatches, disagreement, absent policy fields and unchanged
allow/deny handling. Six of those eight cases fail on the preceding code.
The existing fake-engine fixture now returns the rule ID already used in
its chain hash, matching real engines. These tests use isolated engine
responses; the dual-lane release certification remains separate.

## Who approves (RealityEngine_Manager#473)

The approver is authenticated, never named by the request. `POST
/api/acs/asks/:id` takes the approver from the TLS client certificate: one
the lane CA verifies, carrying exactly one `URI:urn:re:approver:<name>` SAN.
RealityEngine_CI's lane PKI writes that SAN only for `re_pki.py issue NAME
--kind client --approver`, so a harness, service or engine certificate cannot
approve.

| Request | Answer |
|---|---|
| No certificate, or plaintext | 401 |
| A lane certificate without an approver SAN, or naming more than one approver | 403 |
| A body `approver` that differs from the certificate's | 403 |
| The preparer's own approver certificate (GOV07) | 403 |
| A certificate from another CA | refused at the connection |

The Manager backend's port stays user-facing: under lane TLS it asks for a
client certificate but requires none (`optional`), and refuses one the lane CA
doesn't verify.

This is the v0.0.3 stand-in (owner, 2026-12-26). In v0.0.4 the review moves
to the lifecycle, where a WebID reviewer signed in with Solid-OIDC decides
(localAssetStorageStack#77, RealityEngine_CI#1187).

## Asks under review (RealityEngine_CI#1187)

An ask is no longer a deny that leaves a record nothing uses (owner,
2026-12-26: design 2, the lifecycle hosts the review).

1. **Bound to the call.** When the Guardian decides `ask`, it records
   `requestS256`, the SHA-256 of the RFC 8785 form of {hook, request, caller}.
   The request is the hook call's `payload`, so the MCP tool's name and
   arguments. The ask id is random, `acs-ask-<uuid>`, unique across restarts.
2. **Persisted.** Each ask is appended to the ask ledger, `RE_ACS_ASK_LEDGER`
   (default `$RE_INSTANCE_STATE_DIR/manager/acs-asks.jsonl`).
   - The ledger is JSON lines, each HMAC-chained to the one before. The key is
     beside it (`.key`, 0600).
   - It holds ids, hook, preparer, digest and status, never the call's content.
   - At start it is verified and compacted to the asks still live: pending, or
     approved and not yet used. A ledger that doesn't verify refuses the
     Guardian's start.
3. **Reviewed in the lifecycle.** With `LIFECYCLE_URL` and
   `LIFECYCLE_GUARDIAN_TOKEN_FILE` (service role `guardian`), the ask is
   registered with the asset-storage lifecycle (`POST /asks`,
   localAssetStorageStack#77).
   - A person signed in with Solid-OIDC who holds the `reviewer` role and is
     not the preparer decides it there.
   - An ask the lifecycle didn't acknowledge is registered again with the next
     ask and at start.
   - Manager's own `POST /api/acs/asks/:id` then answers 409. Without a
     lifecycle it is still the #473 approver-certificate route.
4. **The retry.** The caller retries the same call naming the ask
   (`ask_id` in the hook call's params; the MCP admission proxy takes it from
   the `x-acs-ask-id` header). If the policy again says `ask`, the call is
   admitted only when all of these hold:
   - the ask was raised for this hook, session and caller, with the same
     `requestS256`;
   - under the lifecycle, its `ask-decided` receipt verifies with the
     lifecycle's `GET /keys`, binds this askId and `requestS256`, says
     `approve`, and doesn't name the preparer; without one, Manager's own
     approval;
   - it hasn't admitted a call before.

   A retry that the policy denies outright is denied whatever ask it names.

| Retry | Answer (`reason_code`) |
|---|---|
| Approved, first use | allow (`ask_approved`) |
| Approved, used before | deny (`ask_already_used`) |
| Other arguments | deny (`ask_request_mismatch`) |
| Another hook, session or caller | deny (`ask_scope_mismatch`) |
| Still pending | deny (`ask_pending`) |
| Denied | deny (`ask_denied`) |
| Receipt doesn't bind the ask and request | deny (`ask_receipt_mismatch`) |
| Lifecycle unreachable, or a receipt that doesn't verify | deny (`ask_review_unavailable`) |
| Unknown ask | deny (`ask_unknown`) |

Under the vote orchestrator, a unanimous `ask` from all five engines comes
through the same evaluator, so it takes the same path (#472).
