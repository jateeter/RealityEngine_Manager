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
