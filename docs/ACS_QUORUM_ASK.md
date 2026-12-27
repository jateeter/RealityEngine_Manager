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
