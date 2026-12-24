# Manager workplan status

Snapshot: 2026-12-21. GitHub issue, milestone and PR states were refreshed for
this snapshot. Historical live browser results are distinguished from the new
clone parity run below. No merge or deployment is implied by a draft PR.

## Current release boundary

The `release-v0.0.3` milestone has **15 closed issues and one open issue**,
[#324](https://github.com/jateeter/RealityEngine_Manager/issues/324).
The `release-v0.0.4` milestone has one open issue, #393; v0.0.5 has no issues.
These are Manager milestone counts, not integrated-suite release certification.

| Item | Current state | Evidence / next step |
| --- | --- | --- |
| #248, tooltip placement and clipping | Closed; [PR #396](https://github.com/jateeter/RealityEngine_Manager/pull/396) merged December 6 | Historical Chromium acceptance: 4/4 specs, 32 hovers, two sizes and 2D/3D; not rerun during clone work |
| #250, CES arcs and live activity | Closed; [PR #397](https://github.com/jateeter/RealityEngine_Manager/pull/397) merged December 6 | Historical Chromium acceptance: 2/2 specs, 36 checks across C++/Lisp/Scala and 2D/3D; not rerun during clone work |
| #324, TypeScript PE clone follower | Implemented and measured; [draft PR #464](https://github.com/jateeter/RealityEngine_Manager/pull/464) open | Final authored-fixture gate: 878 checks across five voting PEs plus TypeScript; 403 PE tests, typecheck and build passed. Coordinated review/merge remains; issue stays open |
| #398, TypeScript run repeatability | Fix prepared; issue remains open pending review/merge | Removed bootstrap-started auto driver and honored boot interning opt-out. Three 30-push runs per participant passed 1,480 checks: 107 dispatches, 597 closed and 11 open K-lines per run on all five voters plus TypeScript. See [verification record](https://github.com/jateeter/RealityEngine_CI/blob/fix/398-pe-repeatability/docs/PE_REPEATABILITY.md); explicit corpus-drive repeatability is distinct from full wire-envelope identity |
| #393, Universe view | [Open](https://github.com/jateeter/RealityEngine_Manager/issues/393); v0.0.4 | Side-by-side engine/corpus/input/reality-event observation. Remains separate from v0.0.3 closure |
| #443, Domains view | [Open](https://github.com/jateeter/RealityEngine_Manager/issues/443); no milestone | [Draft #444](https://github.com/jateeter/RealityEngine_Manager/pull/444) is layout/design work, not a delivered view. Workflow progress API/dependencies and owner decisions remain |

The earlier overlapping TypeScript option-A work,
[PR #394](https://github.com/jateeter/RealityEngine_Manager/pull/394), merged
December 5; [CI#972](https://github.com/jateeter/RealityEngine_CI/issues/972)
is closed. This confirms that recorded change's completion, not the current
activity or completion of any separate workload on another machine.

At this refresh Manager also has **17 open dependency-update PRs**, #447–#463,
plus the separate design draft #444 and clone draft #464. Dependency updates
were not reviewed or merged in this task. GitHub's current open-PR list is
authoritative if this count moves.

## Coordinated clone implementation

All feature branches were pushed and all eight PRs were created as drafts:

| Repository | Draft PR |
| --- | --- |
| CI, normative contract and gate | [#1113](https://github.com/jateeter/RealityEngine_CI/pull/1113) |
| Machines, authored normalization schema | [#596](https://github.com/jateeter/RealityEngine_Machines/pull/596) |
| C++ voter | [#274](https://github.com/jateeter/RealityEngine_CPP/pull/274) |
| Lisp voter | [#271](https://github.com/jateeter/RealityEngine_LSP/pull/271) |
| Scala voter | [#288](https://github.com/jateeter/RealityEngine_Scala/pull/288) |
| Rust voter | [#137](https://github.com/jateeter/RealityEngine_Rust/pull/137) |
| Go voter | [#88](https://github.com/jateeter/RealityEngine_GO/pull/88) |
| TypeScript follower | [#464](https://github.com/jateeter/RealityEngine_Manager/pull/464) |

The gate uses machine-authored numeric rules and cloneId plus generation,
checks completion routing and recycle/reuse cleanup, and compares all five
voters before measuring the follower. Three positive runs (normal, zero-cell,
16-cell fanout) passed 242 checks each; four invalid-rule runs passed 38 each,
including unchanged RE commit/step clocks on refusal. Each run used isolated
TLS 1.3/mTLS processes and free ports. No foreign universe was restarted.
[Detailed implementation and reproduction record](https://github.com/jateeter/RealityEngine_CI/blob/feat/324-clone-pe-composition/docs/CLONE_PE_COMPOSITION_PLAN.md).

Remaining limits and gates:

- Existing corpus producer edges still need owner-authored executable rules;
  missing rules fail closed. This is authored synthetic-fixture parity, not
  full production corpus migration or external agent delivery certification.
- Lisp's broad suite has a pre-existing count assertion (1,058 expected versus
  1,074 measured on both the changed and exact unchanged base); its final image
  and every live clone case pass.
- Machines' hosted corpus job fails its stale recorded-shard check for
  ai-services and legal-services (367 tests, one failure, 13 skipped). The
  normalization PR changes no machine JSON or recorded cesgen registry/shard
  data. A full live five-voter shard refresh is separate from this bounded gate.
- Drafts await coordinated review and remaining hosted checks. They are not
  claimed merged, deployed, or uniformly hosted-green.

Recommended order: review the coordinated #324 implementation and corpus
rollout boundary plus the #398 fix and repeatability evidence; retain #393 in v0.0.4 and
#443 as design/dependency work until their scope is settled.
