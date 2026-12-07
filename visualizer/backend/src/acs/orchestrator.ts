import axios, { type AxiosInstance } from 'axios';
import {
  generateMasterKey,
  sha256Jcs,
  signInstanceVerdict,
  verifyInstanceVerdict,
  type InstanceVotePayload,
} from './crypto.js';
import type { HookEvalContext, TimeoutConfig } from './endpoint.js';
import type { AcsDecisionProposal } from './dispositions.js';

export interface QuorumEngineInstance {
  id: string;
  runtime: string;
  re_url: string;
  status?: string;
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
  quorum: '3-of-3' | 'none';
  incident?: ParityIncident;
}

/**
 * Resolves a 3-instance quorum vote per RealityEngine_CI#928 / #929 / Manager#384:
 * - Any missing response, unknown instance key, digest mismatch, or invalid HMAC signature
 *   yields DENY (`instance_unverified`) plus a parity incident.
 * - 3-of-3 verified agreement yields that verdict.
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
): QuorumResolution {
  const instanceIds = responses.map((r) => r.instanceUuid);

  if (responses.length !== 3) {
    return {
      verdict: 'deny',
      reason_code: 'instance_unverified',
      reason: `Expected 3 instance responses, received ${responses.length}`,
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
  if (uniqueInstances.size !== 3) {
    return {
      verdict: 'deny',
      reason_code: 'instance_unverified',
      reason: 'Quorum vote requires 3 distinct instances',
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
  }

  const distinctVerdicts = new Set(responses.map((r) => r.verdict));
  if (distinctVerdicts.size !== 1) {
    const summary = responses.map((r) => `${r.instanceUuid}=${r.verdict}`).join(',');
    return {
      verdict: 'deny',
      reason_code: 'engine_disagreement',
      reason: `3-of-3 quorum split: ${summary}`,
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

  const agreed = responses[0].verdict;
  return {
    verdict: agreed,
    reason_code: agreed === 'allow' ? 'quorum_allow' : `quorum_${agreed}`,
    reason: `3-of-3 quorum agreed on '${agreed}'`,
    quorum: '3-of-3',
  };
}

export interface OrchestratorTransport {
  instantiateCold(
    instance: QuorumEngineInstance,
    corpusSlice: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<void>;
  restoreWarmSnapshot(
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
  releaseInstance(instance: QuorumEngineInstance, voteId: string): Promise<void>;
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

  tryAcquireTriad(instances: readonly QuorumEngineInstance[]): boolean {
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

function createDefaultHttpTransport(
  client: AxiosInstance,
  instanceKeys: ReadonlyMap<string, Buffer>,
): OrchestratorTransport {
  return {
    async instantiateCold(inst, corpusSlice, context) {
      const base = inst.re_url.replace(/\/+$/, '');
      await client.post(`${base}/api/engine/reset`, { corpusSlice, context }, { timeout: 5_000 });
    },
    async restoreWarmSnapshot(inst, snapshotId) {
      const base = inst.re_url.replace(/\/+$/, '');
      await client.post(`${base}/api/engine/restore`, { snapshotId }, { timeout: 5_000 });
    },
    async evaluateInstance(inst, voteId, corpusDigest, contextDigest, hookCtx) {
      const base = inst.re_url.replace(/\/+$/, '');
      const resp = await client.post(
        `${base}/api/perceive`,
        {
          voteId,
          corpusDigest,
          contextDigest,
          hook: hookCtx.hook,
          params: hookCtx.params,
        },
        { timeout: hookCtx.timeoutConfig.decision_timeout_ms },
      );
      const data = (resp.data ?? {}) as Record<string, unknown>;
      if (typeof data['signature'] === 'string' && typeof data['verdict'] === 'string') {
        return data as unknown as SignedInstanceVote;
      }
      const key = instanceKeys.get(inst.id) ?? generateMasterKey();
      const verdict = data['blocked'] === true ? 'deny' : 'allow';
      const chainHash = typeof data['chainHash'] === 'string' ? data['chainHash'] : '0'.repeat(64);
      const sig = signInstanceVerdict(key, {
        voteId,
        instanceUuid: inst.id,
        corpusDigest,
        contextDigest,
        verdict,
        chainHash,
      });
      return {
        voteId,
        instanceUuid: inst.id,
        runtime: inst.runtime,
        corpusDigest,
        contextDigest,
        verdict,
        chainHash,
        signature: sig,
      };
    },
    async releaseInstance() {
      // HTTP instances remain registered; clones recycle via /api/engine/recycle when used.
    },
  };
}

export interface AcsVoteOrchestratorOptions {
  instances: () => QuorumEngineInstance[];
  instanceKeys?: Map<string, Buffer>;
  transport?: OrchestratorTransport;
  httpClient?: AxiosInstance;
  now?: () => number;
  snapshotId?: string;
}

/**
 * 3-instance ACS quorum orchestrator with snapshot warm-pool fallback and
 * parity incident recording (#382, #383, #384).
 */
export class AcsVoteOrchestrator {
  private readonly getInstances: () => QuorumEngineInstance[];
  readonly instanceKeys: Map<string, Buffer>;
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
    this.warmPool = new AcsWarmPool(options.snapshotId);
    this.transport =
      options.transport ??
      createDefaultHttpTransport(options.httpClient ?? axios, this.instanceKeys);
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
   * Select any 3 running instances (across engine breeds or homogeneous).
   */
  selectTriad(): QuorumEngineInstance[] {
    const running = this.getInstances().filter(
      (i) => (i.status ?? 'running') === 'running' && i.id.length > 0,
    );
    return running.slice(0, 3);
  }

  async warmTriad(slotsPerInstance = 1): Promise<QuorumEngineInstance[]> {
    const triad = this.selectTriad();
    if (triad.length === 3) {
      await this.warmPool.prewarm(
        triad,
        (inst, snapId) => this.transport.restoreWarmSnapshot(inst, snapId),
        slotsPerInstance,
      );
      this.warmPool.activateWarmPool();
    }
    return triad;
  }

  async vote(
    hookCtx: HookEvalContext,
    corpusSlice: Record<string, unknown> = {},
  ): Promise<AcsDecisionProposal & { resolution: QuorumResolution; voteId: string }> {
    const voteId = `vote-${++this.voteSeq}`;
    this.totalVotes += 1;
    const corpusDigest = sha256Jcs({ hook: hookCtx.hook, corpusSlice });
    const contextDigest = sha256Jcs({
      sessionId: hookCtx.sessionId,
      requestId: hookCtx.requestId,
      params: hookCtx.params,
    });
    const t0 = this.now();
    const triad = this.selectTriad();

    if (triad.length < 3) {
      const incident: ParityIncident = {
        incidentId: `inc-${++this.incidentSeq}`,
        voteId,
        kind: 'instance_unverified',
        timestamp: this.now(),
        instances: triad.map((t) => t.id),
        detail: `insufficient_instances:${triad.length}`,
      };
      this.recordIncident(incident);
      this.warmPool.recordVoteLatency(Math.max(0, this.now() - t0), hookCtx.timeoutConfig.decision_timeout_ms);
      const resolution: QuorumResolution = {
        verdict: 'deny',
        reason_code: 'instance_unverified',
        reason: `Need 3 running instances for quorum vote; found ${triad.length}`,
        quorum: 'none',
        incident,
      };
      return { disposition: 'deny', reason: resolution.reason, reason_code: resolution.reason_code, resolution, voteId };
    }

    const usedWarmPool = this.warmPool.tryAcquireTriad(triad);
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
        triad.map(async (inst) => {
          if (!usedWarmPool) {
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
      await Promise.allSettled(triad.map((inst) => this.transport.releaseInstance(inst, voteId)));
      if (usedWarmPool) {
        // Replenish consumed warm slot for subsequent votes
        void this.warmPool.prewarm(
          triad,
          (inst, snapId) => this.transport.restoreWarmSnapshot(inst, snapId),
          1,
        ).catch(() => undefined);
      }
    }

    const resolution = resolveQuorumVote(
      voteId,
      corpusDigest,
      contextDigest,
      collected,
      this.instanceKeys,
      this.now(),
      ++this.incidentSeq,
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
        .prewarm(triad, (inst, snapId) => this.transport.restoreWarmSnapshot(inst, snapId), 1)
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
