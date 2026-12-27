import axios, { type AxiosInstance } from 'axios';
import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sha256Jcs, verifyInstanceVerdict, type InstanceVotePayload } from './crypto.js';
import type { HookEvalContext, TimeoutConfig } from './endpoint.js';
import type { AcsDecisionProposal } from './dispositions.js';
import { policyContext } from './policy.js';
import { QUORUM_NAME, VOTERS } from '../votingSet.js';

export interface QuorumEngineInstance {
  id: string;
  /** The instance's own UUID (the instance registry's instance_uuid): the key a verdict is checked against. */
  instance_uuid?: string;
  runtime: string;
  re_url: string;
  status?: string;
  /** 'follower' never votes, whatever its runtime (QUORUM_CONTRACT). */
  role?: string;
}

export interface SignedInstanceVote {
  voteId: string;
  instanceUuid: string;
  runtime?: string;
  corpusDigest: string;
  contextDigest: string;
  verdict: 'allow' | 'deny' | 'ask' | 'defer';
  chainHash: string;
  signature: string;
  /** Policy decision bound by chainHash on SURFACE_SPEC 1.7.0 engine votes. */
  disposition?: 'allow' | 'deny' | 'ask';
  ruleId?: string;
  reason?: string;
}

export interface ParityIncident {
  incidentId: string;
  voteId: string;
  kind: 'engine_disagreement' | 'instance_unverified';
  timestamp: number;
  instances: string[];
  detail: string;
}

export interface QuorumResolution {
  verdict: 'allow' | 'deny' | 'ask' | 'defer';
  reason_code: string;
  reason: string;
  quorum: typeof QUORUM_NAME | 'none';
  incident?: ParityIncident;
}

/**
 * Resolves a quorum vote of the voting set (one instance per voting runtime,
 * `VOTERS`, 5-of-5 since RealityEngine_CI#839) per RealityEngine_CI#928 / #929 /
 * Manager#384:
 * - Any missing response, unknown instance key, digest mismatch, or invalid HMAC signature
 *   yields DENY (`instance_unverified`) plus a parity incident.
 * - N-of-N verified agreement yields that verdict; there is no majority.
 * - Any split among verified instances yields DENY (`engine_disagreement`) plus a parity incident.
 */
export function resolveQuorumVote(
  voteId: string,
  expectedCorpusDigest: string,
  expectedContextDigest: string,
  responses: readonly SignedInstanceVote[],
  instanceKeys: ReadonlyMap<string, Buffer>,
  nowMs = Date.now(),
  incidentSeq = 1,
  expectedHook?: string,
): QuorumResolution {
  const instanceIds = responses.map((r) => r.instanceUuid);

  if (responses.length !== VOTERS.length) {
    return {
      verdict: 'deny',
      reason_code: 'instance_unverified',
      reason: `Expected ${VOTERS.length} instance responses, received ${responses.length}`,
      quorum: 'none',
      incident: {
        incidentId: `inc-${incidentSeq}`,
        voteId,
        kind: 'instance_unverified',
        timestamp: nowMs,
        instances: instanceIds,
        detail: `incomplete_quorum:${responses.length}`,
      },
    };
  }

  const uniqueInstances = new Set(instanceIds);
  if (uniqueInstances.size !== VOTERS.length) {
    return {
      verdict: 'deny',
      reason_code: 'instance_unverified',
      reason: `Quorum vote requires ${VOTERS.length} distinct instances`,
      quorum: 'none',
      incident: {
        incidentId: `inc-${incidentSeq}`,
        voteId,
        kind: 'instance_unverified',
        timestamp: nowMs,
        instances: instanceIds,
        detail: 'duplicate_instance_in_vote',
      },
    };
  }

  for (const resp of responses) {
    const key = instanceKeys.get(resp.instanceUuid);
    if (!key) {
      return {
        verdict: 'deny',
        reason_code: 'instance_unverified',
        reason: `No signing key registered for instance ${resp.instanceUuid}`,
        quorum: 'none',
        incident: {
          incidentId: `inc-${incidentSeq}`,
          voteId,
          kind: 'instance_unverified',
          timestamp: nowMs,
          instances: instanceIds,
          detail: `missing_key:${resp.instanceUuid}`,
        },
      };
    }
    if (
      resp.voteId !== voteId ||
      resp.corpusDigest !== expectedCorpusDigest ||
      resp.contextDigest !== expectedContextDigest
    ) {
      return {
        verdict: 'deny',
        reason_code: 'instance_unverified',
        reason: `Vote digest/id mismatch from instance ${resp.instanceUuid}`,
        quorum: 'none',
        incident: {
          incidentId: `inc-${incidentSeq}`,
          voteId,
          kind: 'instance_unverified',
          timestamp: nowMs,
          instances: instanceIds,
          detail: `digest_mismatch:${resp.instanceUuid}`,
        },
      };
    }
    const payload: InstanceVotePayload = {
      voteId: resp.voteId,
      instanceUuid: resp.instanceUuid,
      corpusDigest: resp.corpusDigest,
      contextDigest: resp.contextDigest,
      verdict: resp.verdict,
      chainHash: resp.chainHash,
    };
    if (!verifyInstanceVerdict(key, payload, resp.signature)) {
      return {
        verdict: 'deny',
        reason_code: 'instance_unverified',
        reason: `Invalid verdict signature from instance ${resp.instanceUuid}`,
        quorum: 'none',
        incident: {
          incidentId: `inc-${incidentSeq}`,
          voteId,
          kind: 'instance_unverified',
          timestamp: nowMs,
          instances: instanceIds,
          detail: `bad_signature:${resp.instanceUuid}`,
        },
      };
    }
    // The binary verdict deliberately represents ASK as DENY. Recover ASK
    // only from the policy decision authenticated by the signed chain hash.
    if (resp.disposition !== undefined || resp.ruleId !== undefined) {
      const disposition = resp.disposition;
      if (
        !expectedHook ||
        !['allow', 'deny', 'ask'].includes(disposition ?? '') ||
        typeof resp.ruleId !== 'string' ||
        resp.verdict !== (disposition === 'allow' ? 'allow' : 'deny') ||
        resp.chainHash !== sha256Jcs({ voteId, hook: expectedHook, disposition, ruleId: resp.ruleId })
      ) {
        return {
          verdict: 'deny', reason_code: 'instance_unverified',
          reason: `Unverified policy disposition from instance ${resp.instanceUuid}`,
          quorum: 'none',
          incident: {
            incidentId: `inc-${incidentSeq}`, voteId, kind: 'instance_unverified',
            timestamp: nowMs, instances: instanceIds,
            detail: `policy_disposition_mismatch:${resp.instanceUuid}`,
          },
        };
      }
    }
  }

  const decision = (r: SignedInstanceVote) => r.disposition ?? r.verdict;
  const distinctVerdicts = new Set(responses.map(decision));
  if (distinctVerdicts.size !== 1) {
    const summary = responses.map((r) => `${r.instanceUuid}=${decision(r)}`).join(',');
    return {
      verdict: 'deny',
      reason_code: 'engine_disagreement',
      reason: `${QUORUM_NAME} quorum split: ${summary}`,
      quorum: 'none',
      incident: {
        incidentId: `inc-${incidentSeq}`,
        voteId,
        kind: 'engine_disagreement',
        timestamp: nowMs,
        instances: instanceIds,
        detail: summary,
      },
    };
  }

  const agreed = decision(responses[0]);
  return {
    verdict: agreed,
    reason_code: agreed === 'allow' ? 'quorum_allow' : `quorum_${agreed}`,
    reason: `${QUORUM_NAME} quorum agreed on '${agreed}'`,
    quorum: QUORUM_NAME,
  };
}

/**
 * What a voter is asked to decide (SURFACE_SPEC 1.7.0, RealityEngine_CI#1175):
 * the hook and the context its per-call policy reads. Its JCS digest is the
 * vote's contextDigest, which each voter computes from the same object.
 */
export function voteContext(hookCtx: HookEvalContext): Record<string, unknown> {
  return { hook: hookCtx.hook, ...policyContext(hookCtx) };
}

/**
 * The instance signing keys, `RE_ACS_INSTANCE_KEYS_FILE`: a JSON object of
 * instance UUID to 64-hex key, written by CI beside each instance's own key
 * file. Re-read when the file changes; an unreadable file is no keys, so every
 * vote is unverified and denied.
 */
export function instanceKeysFromFile(path: string | undefined): () => Map<string, Buffer> {
  let mtime = -1;
  let keys = new Map<string, Buffer>();
  return () => {
    if (!path) return keys;
    try {
      const m = statSync(path).mtimeMs;
      if (m !== mtime) {
        const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        const next = new Map<string, Buffer>();
        for (const [uuid, hex] of Object.entries(doc)) {
          if (typeof hex === 'string' && /^[0-9a-fA-F]{64}$/.test(hex)) next.set(uuid, Buffer.from(hex, 'hex'));
        }
        keys = next;
        mtime = m;
      }
    } catch {
      keys = new Map();
      mtime = -1;
    }
    return keys;
  };
}

export interface OrchestratorTransport {
  /** Optional: the HTTP transport needs none, a vote commits nothing (#1175). */
  instantiateCold?(
    instance: QuorumEngineInstance,
    corpusSlice: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<void>;
  restoreWarmSnapshot?(
    instance: QuorumEngineInstance,
    snapshotId: string,
  ): Promise<void>;
  evaluateInstance(
    instance: QuorumEngineInstance,
    voteId: string,
    corpusDigest: string,
    contextDigest: string,
    hookCtx: HookEvalContext,
  ): Promise<SignedInstanceVote>;
  releaseInstance?(instance: QuorumEngineInstance, voteId: string): Promise<void>;
}

export interface LatencySnapshot {
  count: number;
  lastVoteLatencyMs: number | null;
  p95VoteLatencyMs: number | null;
  budgetExceededCount: number;
  warmPoolActive: boolean;
  warmPoolHits: number;
  coldInstantiations: number;
  warmPoolSlots: Record<string, number>;
}

/**
 * Snapshot-backed warm instance pool + vote latency tracker (Manager#383).
 */
export class AcsWarmPool {
  private readonly slots = new Map<string, string[]>();
  private readonly samplesMs: number[] = [];
  private budgetExceededCount = 0;
  private warmPoolActive = false;
  private warmPoolHits = 0;
  private coldInstantiations = 0;

  constructor(private readonly snapshotId = 'acs-vote-baseline') {}

  async prewarm(
    instances: readonly QuorumEngineInstance[],
    restoreFn: (inst: QuorumEngineInstance, snapshotId: string) => Promise<void>,
    slotsPerInstance = 1,
  ): Promise<void> {
    for (const inst of instances) {
      const queue = this.slots.get(inst.id) ?? [];
      while (queue.length < slotsPerInstance) {
        await restoreFn(inst, this.snapshotId);
        queue.push(`${this.snapshotId}:${inst.id}:${Date.now()}`);
      }
      this.slots.set(inst.id, queue);
    }
  }

  tryAcquireVoters(instances: readonly QuorumEngineInstance[]): boolean {
    if (!this.warmPoolActive) return false;
    for (const inst of instances) {
      const q = this.slots.get(inst.id);
      if (!q || q.length === 0) return false;
    }
    for (const inst of instances) {
      this.slots.get(inst.id)!.shift();
    }
    this.warmPoolHits += 1;
    return true;
  }

  recordColdInstantiation(): void {
    this.coldInstantiations += 1;
  }

  recordVoteLatency(elapsedMs: number, budgetMs: number): void {
    this.samplesMs.push(elapsedMs);
    if (this.samplesMs.length > 256) {
      this.samplesMs.shift();
    }
    if (elapsedMs > budgetMs) {
      this.budgetExceededCount += 1;
      // Switch subsequent votes to snapshot-restored warm pool fallback (#383).
      this.warmPoolActive = true;
    }
  }

  isWarmPoolActive(): boolean {
    return this.warmPoolActive;
  }

  activateWarmPool(): void {
    this.warmPoolActive = true;
  }

  snapshot(): LatencySnapshot {
    let p95: number | null = null;
    if (this.samplesMs.length > 0) {
      const sorted = [...this.samplesMs].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
      p95 = sorted[idx];
    }
    const slotCounts: Record<string, number> = {};
    for (const [k, v] of this.slots.entries()) {
      slotCounts[k] = v.length;
    }
    return {
      count: this.samplesMs.length,
      lastVoteLatencyMs:
        this.samplesMs.length > 0 ? this.samplesMs[this.samplesMs.length - 1] : null,
      p95VoteLatencyMs: p95,
      budgetExceededCount: this.budgetExceededCount,
      warmPoolActive: this.warmPoolActive,
      warmPoolHits: this.warmPoolHits,
      coldInstantiations: this.coldInstantiations,
      warmPoolSlots: slotCounts,
    };
  }
}

/**
 * Asks each voter through POST /api/engine/process with `acsVote`
 * (SURFACE_SPEC 1.7.0, RealityEngine_CI#1175): the route commits nothing, and
 * the voter signs its verdict with its own key. A voter that answers anything
 * but a signed verdict has not voted; nothing is signed on its behalf.
 */
function createDefaultHttpTransport(client: AxiosInstance): OrchestratorTransport {
  return {
    async evaluateInstance(inst, voteId, _corpusDigest, _contextDigest, hookCtx) {
      const base = inst.re_url.replace(/\/+$/, '');
      const resp = await client.post(
        `${base}/api/engine/process`,
        { acsVote: { voteId, ...voteContext(hookCtx) } },
        { timeout: hookCtx.timeoutConfig.decision_timeout_ms },
      );
      const result = ((resp.data ?? {}) as Record<string, unknown>)['result'] as Record<string, unknown> | undefined;
      const v = (result?.['acsVerdict'] ?? null) as Record<string, unknown> | null;
      if (!v || typeof v['signature'] !== 'string' || typeof v['verdict'] !== 'string') {
        throw new Error(`instance ${inst.id} answered no signed verdict`);
      }
      // The instance registry names the UUID this voter must sign as.
      if (inst.instance_uuid && v['instanceUuid'] !== inst.instance_uuid) {
        throw new Error(`instance ${inst.id} signed as ${String(v['instanceUuid'])}, not ${inst.instance_uuid}`);
      }
      return { ...(v as unknown as SignedInstanceVote), runtime: inst.runtime };
    },
  };
}

export interface AcsVoteOrchestratorOptions {
  instances: () => QuorumEngineInstance[];
  instanceKeys?: Map<string, Buffer>;
  /** Re-read before each vote (RE_ACS_INSTANCE_KEYS_FILE); merged over instanceKeys. */
  instanceKeysSource?: () => Map<string, Buffer>;
  /**
   * The per-call policy's digest: every voter's corpusDigest must equal it
   * (SURFACE_SPEC 1.7.0). Without one the digest is the legacy
   * sha256(JCS({hook, corpusSlice})), which no engine signs.
   */
  policyDigest?: string;
  transport?: OrchestratorTransport;
  httpClient?: AxiosInstance;
  now?: () => number;
  snapshotId?: string;
}

/**
 * ACS quorum orchestrator over the voting set (one running instance per voting
 * runtime, N-of-N) with snapshot warm-pool fallback and parity incident
 * recording (#382, #383, #384).
 */
export class AcsVoteOrchestrator {
  private readonly getInstances: () => QuorumEngineInstance[];
  readonly instanceKeys: Map<string, Buffer>;
  private readonly instanceKeysSource?: () => Map<string, Buffer>;
  private readonly policyDigest?: string;
  private readonly transport: OrchestratorTransport;
  readonly warmPool: AcsWarmPool;
  private readonly incidents: ParityIncident[] = [];
  private readonly now: () => number;
  private voteSeq = 0;
  private incidentSeq = 0;
  private totalVotes = 0;
  private agreedVotes = 0;

  constructor(options: AcsVoteOrchestratorOptions) {
    this.getInstances = options.instances;
    this.instanceKeys = options.instanceKeys ?? new Map<string, Buffer>();
    this.instanceKeysSource = options.instanceKeysSource;
    this.policyDigest = options.policyDigest;
    this.warmPool = new AcsWarmPool(options.snapshotId);
    this.transport = options.transport ?? createDefaultHttpTransport(options.httpClient ?? axios);
    this.now = options.now ?? (() => Date.now());
  }

  registerInstanceKey(instanceId: string, key: Buffer): void {
    this.instanceKeys.set(instanceId, key);
  }

  listIncidents(): readonly ParityIncident[] {
    return this.incidents;
  }

  latencySnapshot(): LatencySnapshot {
    return this.warmPool.snapshot();
  }

  statusJson(): Record<string, unknown> {
    return {
      totalVotes: this.totalVotes,
      agreedVotes: this.agreedVotes,
      incidentCount: this.incidents.length,
      latency: this.warmPool.snapshot(),
    };
  }

  /**
   * The first running, non-follower instance of each voting runtime, in
   * `VOTERS` order. A runtime with no such instance is absent, and the vote
   * then refuses: clones of one runtime are not the voting set (CI#839).
   */
  selectVoters(): QuorumEngineInstance[] {
    const running = this.getInstances().filter(
      (i) => (i.status ?? 'running') === 'running' && i.id.length > 0 && i.role !== 'follower',
    );
    const voters: QuorumEngineInstance[] = [];
    for (const runtime of VOTERS) {
      const inst = running.find((i) => i.runtime === runtime);
      if (inst) voters.push(inst);
    }
    return voters;
  }

  async warmVoters(slotsPerInstance = 1): Promise<QuorumEngineInstance[]> {
    const voters = this.selectVoters();
    if (voters.length === VOTERS.length) {
      await this.warmPool.prewarm(
        voters,
        (inst, snapId) => this.restore(inst, snapId),
        slotsPerInstance,
      );
      this.warmPool.activateWarmPool();
    }
    return voters;
  }

  private async restore(inst: QuorumEngineInstance, snapId: string): Promise<void> {
    await this.transport.restoreWarmSnapshot?.(inst, snapId);
  }

  /** The keys a vote is verified with: the registered ones, then the key file's. */
  private keysForVote(): Map<string, Buffer> {
    if (!this.instanceKeysSource) return this.instanceKeys;
    return new Map([...this.instanceKeys, ...this.instanceKeysSource()]);
  }

  async vote(
    hookCtx: HookEvalContext,
    corpusSlice: Record<string, unknown> = {},
  ): Promise<AcsDecisionProposal & { resolution: QuorumResolution; voteId: string }> {
    // Unique across restarts: a voter's signature binds the voteId.
    const voteId = `vote-${randomUUID()}-${++this.voteSeq}`;
    this.totalVotes += 1;
    const corpusDigest = this.policyDigest ?? sha256Jcs({ hook: hookCtx.hook, corpusSlice });
    const contextDigest = sha256Jcs(voteContext(hookCtx));
    const t0 = this.now();
    const voters = this.selectVoters();

    if (voters.length < VOTERS.length) {
      const incident: ParityIncident = {
        incidentId: `inc-${++this.incidentSeq}`,
        voteId,
        kind: 'instance_unverified',
        timestamp: this.now(),
        instances: voters.map((t) => t.id),
        detail: `insufficient_instances:${voters.length}:missing=${VOTERS.filter((v) => !voters.some((t) => t.runtime === v)).join(',')}`,
      };
      this.recordIncident(incident);
      this.warmPool.recordVoteLatency(Math.max(0, this.now() - t0), hookCtx.timeoutConfig.decision_timeout_ms);
      const resolution: QuorumResolution = {
        verdict: 'deny',
        reason_code: 'instance_unverified',
        reason: `Need one running instance of each voting runtime (${VOTERS.join(', ')}); found ${voters.length}`,
        quorum: 'none',
        incident,
      };
      return { disposition: 'deny', reason: resolution.reason, reason_code: resolution.reason_code, resolution, voteId };
    }

    const usedWarmPool = this.warmPool.tryAcquireVoters(voters);
    if (!usedWarmPool) {
      this.warmPool.recordColdInstantiation();
    }

    const contextPayload = {
      sessionId: hookCtx.sessionId,
      agentId: hookCtx.agentId,
      hook: hookCtx.hook,
      contextDigest,
    };

    const collected: SignedInstanceVote[] = [];
    try {
      const settled = await Promise.allSettled(
        voters.map(async (inst) => {
          if (!usedWarmPool && this.transport.instantiateCold) {
            await this.transport.instantiateCold(inst, corpusSlice, contextPayload);
          }
          return this.transport.evaluateInstance(
            inst,
            voteId,
            corpusDigest,
            contextDigest,
            hookCtx,
          );
        }),
      );
      for (const s of settled) {
        if (s.status === 'fulfilled') {
          collected.push(s.value);
        }
      }
    } finally {
      await Promise.allSettled(voters.map((inst) => this.transport.releaseInstance?.(inst, voteId)));
      if (usedWarmPool) {
        // Replenish consumed warm slot for subsequent votes
        void this.warmPool.prewarm(
          voters,
          (inst, snapId) => this.restore(inst, snapId),
          1,
        ).catch(() => undefined);
      }
    }

    const resolution = resolveQuorumVote(
      voteId,
      corpusDigest,
      contextDigest,
      collected,
      this.keysForVote(),
      this.now(),
      ++this.incidentSeq,
      hookCtx.hook,
    );
    if (resolution.incident) {
      this.recordIncident(resolution.incident);
    } else {
      // Revert unused incidentSeq increment when quorum succeeded
      this.incidentSeq -= 1;
      this.agreedVotes += 1;
    }

    const elapsedMs = Math.max(0, this.now() - t0);
    const prevWarm = this.warmPool.isWarmPoolActive();
    this.warmPool.recordVoteLatency(elapsedMs, hookCtx.timeoutConfig.decision_timeout_ms);
    if (!prevWarm && this.warmPool.isWarmPoolActive()) {
      // Cold instantiation blew the decision_timeout_ms budget: prepare warm snapshot pool now (#383).
      await this.warmPool
        .prewarm(voters, (inst, snapId) => this.restore(inst, snapId), 1)
        .catch(() => undefined);
    }

    return {
      disposition: resolution.verdict,
      reason: resolution.reason,
      reason_code: resolution.reason_code,
      preparer: hookCtx.agentId,
      resolution,
      voteId,
    };
  }

  private recordIncident(inc: ParityIncident): void {
    this.incidents.push(inc);
    while (this.incidents.length > 256) {
      this.incidents.shift();
    }
  }
}

export function evaluatorFromOrchestrator(
  orchestrator: AcsVoteOrchestrator,
): (ctx: HookEvalContext) => Promise<AcsDecisionProposal> {
  return (ctx: HookEvalContext) => orchestrator.vote(ctx);
}
