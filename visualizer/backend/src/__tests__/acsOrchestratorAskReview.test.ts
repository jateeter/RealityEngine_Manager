// Under the vote orchestrator (RealityEngine_CI#1175, #472), a unanimous
// engine-signed `ask` takes the same lifecycle review path as the policy's
// (RealityEngine_CI#1187): it is registered for review bound to its request, and
// the retried call is admitted once on an approval. On the retry the five
// engines vote again, and the approval only stands in for a renewed unanimous
// `ask`: a split or a unanimous `deny` is still a deny.

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { AcsGuardianEndpoint, ACS_VERSION } from '../acs/endpoint.js';
import { AcsVoteOrchestrator, evaluatorFromOrchestrator, type SignedInstanceVote } from '../acs/orchestrator.js';
import { sha256Jcs, signInstanceVerdict } from '../acs/crypto.js';
import { askRequestS256, type AskDecidedReceipt, type AskReview, type AskReviewRegistration } from '../acs/ask-review.js';
import { VOTERS } from '../votingSet.js';

const now = 1_765_070_600_000;
const masterKey = Buffer.alloc(32, 43);
const HOOK = 'protocols/MCP/tools/call';
const REVIEWER = 'https://assets-css.localhost:13443/reviewer/profile/card#me';
const instances = VOTERS.map((runtime) => ({ id: `${runtime}-1`, runtime, re_url: 'https://unused.test', status: 'running' }));
const keys = new Map(instances.map((inst, i) => [inst.id, Buffer.alloc(32, i + 11)]));
type Decision = 'allow' | 'deny' | 'ask';

/** The lifecycle review, in memory: what the Guardian registers, and the verified receipt once a reviewer decides. */
function memoryReview() {
  const registered = new Map<string, AskReviewRegistration>();
  const decided = new Map<string, AskDecidedReceipt>();
  const review: AskReview = {
    where: 'memory',
    async register(ask) { registered.set(ask.askId, ask); },
    async decision(askId) { return decided.get(askId) ?? null; },
  };
  const decide = (askId: string, decision: 'approve' | 'deny') => {
    const a = registered.get(askId)!;
    decided.set(askId, { id: `rcpt-${askId}`, type: 'ask-decided', askId, requestS256: a.requestS256, decision,
      approver: REVIEWER, decidedAt: new Date(now).toISOString(), kid: 'k', signature: 's' });
  };
  return { review, registered, decide };
}

function setup() {
  let vote: (id: string) => Decision = () => 'ask';
  const orchestrator = new AcsVoteOrchestrator({
    instances: () => instances, instanceKeys: keys, policyDigest: 'policy', now: () => now,
    transport: {
      async evaluateInstance(inst, voteId, corpusDigest, contextDigest, ctx) {
        const disposition = vote(inst.id);
        const ruleId = 'mcp-mutation';
        const unsigned = {
          voteId, instanceUuid: inst.id, corpusDigest, contextDigest,
          verdict: disposition === 'allow' ? 'allow' as const : 'deny' as const,
          chainHash: sha256Jcs({ voteId, hook: ctx.hook, disposition, ruleId }),
        };
        return { ...unsigned, disposition, ruleId, runtime: inst.runtime,
          signature: signInstanceVerdict(keys.get(inst.id)!, unsigned) } satisfies SignedInstanceVote;
      },
    },
  });
  const lc = memoryReview();
  const endpoint = new AcsGuardianEndpoint({
    masterKey, now: () => now, evaluator: evaluatorFromOrchestrator(orchestrator), askReview: lc.review,
  });
  const payload = { name: 're.frame_write_document', arguments: { assetId: 'frame-1', text: 'v1' } };
  const call = async (askId?: string) => {
    const reply = await endpoint.handleRpc({
      jsonrpc: '2.0', id: 'call', method: HOOK,
      params: {
        acs_version: ACS_VERSION, request_id: `r-${randomUUID()}`, timestamp: now,
        metadata: { session_id: 'orch-session', agent_id: 'preparer' }, payload,
        ...(askId ? { ask_id: askId } : {}),
      },
    });
    return reply['result'] as { disposition: string; reason_code: string; ask_id?: string };
  };
  const hello = () => endpoint.handleRpc({
    jsonrpc: '2.0', id: 'hello', method: 'handshake/hello',
    params: { acs_version: ACS_VERSION, session_id: 'orch-session', agent_id: 'preparer' },
  });
  return { endpoint, lc, call, hello, payload, setVote: (v: (id: string) => Decision) => { vote = v; } };
}

describe('a unanimous engine-signed ask takes the lifecycle review path (RealityEngine_CI#1187)', () => {
  it('is registered bound to its request, and its approved retry is admitted once', async () => {
    const { endpoint, lc, call, hello, payload } = setup();
    await hello();
    const asked = await call();
    expect(asked).toMatchObject({ disposition: 'ask', reason_code: 'quorum_ask' });
    const askId = asked.ask_id!;
    expect(lc.registered.get(askId)).toMatchObject({ hook: HOOK, preparer: 'preparer', requestS256: askRequestS256(HOOK, payload, 'preparer') });
    expect(endpoint.resolveAsk(askId, { decision: 'approve', approver: 'reviewer' }).status).toBe(409);

    expect(await call(askId)).toMatchObject({ disposition: 'deny', reason_code: 'ask_pending' });
    lc.decide(askId, 'approve');
    expect(await call(askId)).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved', ask_id: askId });
    expect(await call(askId)).toMatchObject({ disposition: 'deny', reason_code: 'ask_already_used' });
  });

  it('an approval does not stand in for a split or a unanimous deny on the retry', async () => {
    const { lc, call, hello, setVote } = setup();
    await hello();
    const askId = (await call()).ask_id!;
    lc.decide(askId, 'approve');
    setVote((id) => (id === instances[0].id ? 'deny' : 'ask'));
    expect(await call(askId)).toMatchObject({ disposition: 'deny', reason_code: 'engine_disagreement' });
    setVote(() => 'deny');
    expect(await call(askId)).toMatchObject({ disposition: 'deny', reason_code: 'quorum_deny' });
    // Neither used the approval: a renewed unanimous ask is still admitted once.
    setVote(() => 'ask');
    expect(await call(askId)).toMatchObject({ disposition: 'allow', reason_code: 'ask_approved' });
  });

  it('a reviewer\'s denial denies the retry', async () => {
    const { lc, call, hello } = setup();
    await hello();
    const askId = (await call()).ask_id!;
    lc.decide(askId, 'deny');
    expect(await call(askId)).toMatchObject({ disposition: 'deny', reason_code: 'ask_denied' });
  });
});
