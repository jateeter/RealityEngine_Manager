import { describe, expect, it } from 'vitest';
import { AcsGuardianEndpoint, ACS_VERSION } from '../acs/endpoint.js';
import { AcsVoteOrchestrator, evaluatorFromOrchestrator, type SignedInstanceVote } from '../acs/orchestrator.js';
import { deriveAcsSessionKey, sha256Jcs, signInstanceVerdict, verifyAcsEnvelope } from '../acs/crypto.js';
import { VOTERS } from '../votingSet.js';

const now = 1_765_070_600_000;
const masterKey = Buffer.alloc(32, 42);
const instances = VOTERS.map((runtime) => ({
  id: `${runtime}-1`, runtime, re_url: 'https://unused.test', status: 'running',
}));
const keys = new Map(instances.map((inst, i) => [inst.id, Buffer.alloc(32, i + 1)]));
type Decision = 'allow' | 'deny' | 'ask';

async function request(
  decide: (id: string) => Decision = () => 'ask',
  edit: (vote: SignedInstanceVote, id: string) => void = () => {},
) {
  const orchestrator = new AcsVoteOrchestrator({
    instances: () => instances, instanceKeys: keys, policyDigest: 'policy', now: () => now,
    transport: {
      async evaluateInstance(inst, voteId, corpusDigest, contextDigest, ctx) {
        const disposition = decide(inst.id);
        const ruleId = 'mcp-mutation';
        const unsigned = {
          voteId, instanceUuid: inst.id, corpusDigest, contextDigest,
          verdict: disposition === 'allow' ? 'allow' as const : 'deny' as const,
          chainHash: sha256Jcs({ voteId, hook: ctx.hook, disposition, ruleId }),
        };
        const vote: SignedInstanceVote = {
          ...unsigned, disposition, ruleId, runtime: inst.runtime,
          signature: signInstanceVerdict(keys.get(inst.id)!, unsigned),
        };
        edit(vote, inst.id);
        return vote;
      },
    },
  });
  const endpoint = new AcsGuardianEndpoint({
    masterKey, now: () => now, evaluator: evaluatorFromOrchestrator(orchestrator),
  });
  await endpoint.handleRpc({
    jsonrpc: '2.0', id: 'hello', method: 'handshake/hello',
    params: { acs_version: ACS_VERSION, session_id: 'ask-session', agent_id: 'preparer' },
  });
  const response = await endpoint.handleRpc({
    jsonrpc: '2.0', id: 'call', method: 'protocols/MCP/tools/call',
    params: {
      acs_version: ACS_VERSION, request_id: 'mutation-1', timestamp: now,
      metadata: { session_id: 'ask-session', agent_id: 'preparer' },
      payload: { name: 're.frame_write_document', arguments: { assetId: 'frame-1' } },
    },
  });
  expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'ask-session'), response)).toBe(true);
  return { endpoint, response, orchestrator };
}

describe('engine-signed ASK reaches distinct-approver handling', () => {
  it('parks a verified unanimous ASK and enforces GOV07 approval and single resolution', async () => {
    const { endpoint, response } = await request();
    expect(response.result).toMatchObject({ disposition: 'ask', reason_code: 'quorum_ask' });
    const asks = endpoint.listAsks('pending').asks;
    expect(asks).toHaveLength(1);
    expect(asks[0].preparer).toBe('preparer');
    expect(endpoint.resolveAsk(asks[0].askId, { decision: 'approve', approver: 'preparer' }).status).toBe(403);
    expect(endpoint.resolveAsk(asks[0].askId, { decision: 'approve', approver: 'reviewer' }).status).toBe(200);
    expect(endpoint.resolveAsk(asks[0].askId, { decision: 'deny', approver: 'reviewer' }).status).toBe(409);
  });

  it.each(['disposition', 'ruleId', 'hook'] as const)('refuses an unbound %s even with an otherwise valid binary verdict', async (field) => {
    const { endpoint, response } = await request(() => 'deny', (vote, id) => {
      if (id !== instances[0].id) return;
      if (field === 'disposition') vote.disposition = 'ask';
      if (field === 'ruleId') vote.ruleId = 'another-rule';
      if (field === 'hook') {
        vote.chainHash = sha256Jcs({ voteId: vote.voteId, hook: 'steps/sessionStart', disposition: vote.disposition, ruleId: vote.ruleId });
        vote.signature = signInstanceVerdict(keys.get(id)!, vote);
      }
    });
    expect(response.result).toMatchObject({ disposition: 'deny', reason_code: 'instance_unverified' });
    expect(endpoint.listAsks().asks).toHaveLength(0);
  });

  it('denies a signed ASK/DENY split although every binary verdict is deny', async () => {
    const { endpoint, response } = await request((id) => id === instances[0].id ? 'deny' : 'ask');
    expect(response.result).toMatchObject({ disposition: 'deny', reason_code: 'engine_disagreement' });
    expect(endpoint.listAsks().asks).toHaveLength(0);
  });

  it('does not infer ASK when a voter omits its bound policy fields', async () => {
    const { endpoint, response } = await request(() => 'ask', (vote, id) => {
      if (id === instances[0].id) { delete vote.disposition; delete vote.ruleId; }
    });
    expect(response.result).toMatchObject({ disposition: 'deny', reason_code: 'engine_disagreement' });
    expect(endpoint.listAsks().asks).toHaveLength(0);
  });

  it.each(['allow', 'deny'] as const)('preserves unanimous %s', async (disposition) => {
    const { endpoint, response } = await request(() => disposition);
    expect(response.result).toMatchObject({ disposition, reason_code: `quorum_${disposition}` });
    expect(endpoint.listAsks().asks).toHaveLength(0);
  });
});
