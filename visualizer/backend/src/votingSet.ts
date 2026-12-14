// The voting set (RealityEngine_CI scripts/lib/voting_set.py, QUORUM_CONTRACT.md
// v2.0): 5-of-5 since 2026-12-09, when Rust and Go became voters (CI#839).
// Every runtime here votes; any other runtime, and any instance registered with
// role 'follower', is measured against them and never votes.
export const VOTERS = ['cpp', 'lsp', 'scala', 'rust', 'go'] as const;
export type Voter = (typeof VOTERS)[number];
export const QUORUM_NAME = '5-of-5' as const;
if (QUORUM_NAME !== `${VOTERS.length}-of-${VOTERS.length}`) {
  throw new Error(`QUORUM_NAME ${QUORUM_NAME} does not name ${VOTERS.length} voters`);
}
