import type { Express, Request, Response } from 'express';
import { ACS_ERROR_CODES, ACS_SUPPORTED_HOOKS, AcsGuardianEndpoint, type AcsGuardianOptions } from './endpoint.js';
import { guardianPolicyFromEnv, policyEvaluator, type GuardianPolicy } from './policy.js';
import {
  AcsVoteOrchestrator,
  evaluatorFromOrchestrator,
  instanceKeysFromFile,
  type QuorumEngineInstance,
} from './orchestrator.js';
import { approverFromRequest, type ApproverIdentity } from './approver.js';
import { AskLedger, askLedgerPath, askReviewFromEnv, type AskReview } from './ask-review.js';

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface MountAcsOptions {
  endpoint?: AcsGuardianEndpoint;
  orchestrator?: AcsVoteOrchestrator;
  instances?: () => QuorumEngineInstance[];
  useOrchestratorEvaluator?: boolean;
  /**
   * The per-call policy (#1175): it decides hooks when the orchestrator does
   * not, and its digest is the corpusDigest every voter must sign when it does.
   */
  policy?: GuardianPolicy | { error: string } | null;
  /** RE_ACS_INSTANCE_KEYS_FILE: instance UUID → 64-hex key, the voters' own keys. */
  instanceKeysFile?: string;
  /**
   * Who approves an ask (#473): the verified client certificate's approver SAN by
   * default. Never the request body. Tests substitute it.
   */
  approverIdentity?: (req: Request) => ApproverIdentity;
  /** The Guardian's own options: where asks persist and who reviews them (RealityEngine_CI#1187). */
  guardian?: AcsGuardianOptions;
}

/**
 * Where asks persist and who reviews them, from the environment
 * (RealityEngine_CI#1187): the ledger at RE_ACS_ASK_LEDGER (default under
 * RE_INSTANCE_STATE_DIR), and the lifecycle review when LIFECYCLE_URL and
 * LIFECYCLE_GUARDIAN_TOKEN_FILE are set. A ledger that does not verify refuses
 * the Guardian's start rather than forgetting what was pending (the endpoint
 * checks that). A state directory that cannot be written keeps asks in memory,
 * as before #1187, and says so: refusing every hook for want of a directory
 * would turn a lost restart into a lost Guardian.
 */
export function acsAskOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): { options: AcsGuardianOptions; warning?: string } | { error: string } {
  let askReview: AskReview | null;
  try {
    askReview = askReviewFromEnv(env);
  } catch (err) {
    return { error: `ACS ask review: ${err instanceof Error ? err.message : String(err)}` };
  }
  const file = askLedgerPath(env);
  try {
    return { options: { askLedger: new AskLedger(file), askReview } };
  } catch (err) {
    return {
      options: { askLedger: null, askReview },
      warning: `ACS ask ledger ${file} cannot be created (${err instanceof Error ? err.message : String(err)}): asks are kept in memory and do not survive a restart`,
    };
  }
}

/** The Guardian for a deployment: its per-call policy if one is given, else fail-closed deny. */
export function guardianEndpointFor(
  policy: MountAcsOptions['policy'],
  base: AcsGuardianOptions = {},
): AcsGuardianEndpoint {
  if (policy && 'error' in policy) {
    return new AcsGuardianEndpoint({ ...base, askLedger: null, ready: false, startupError: policy.error });
  }
  if (policy) {
    return new AcsGuardianEndpoint({ ...base, policyDigest: policy.digest, evaluator: policyEvaluator(policy) });
  }
  return new AcsGuardianEndpoint(base);
}

/** RE_ACS_POLICY_PATH, read against the hooks this Guardian decides. */
export function acsPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): MountAcsOptions['policy'] {
  const r = guardianPolicyFromEnv(ACS_SUPPORTED_HOOKS, env);
  return r && 'policy' in r ? r.policy : r;
}

/**
 * Whether the deployment asks for the vote orchestrator as the Guardian's
 * evaluator: RE_ACS_VOTE_ORCHESTRATOR=on (or true, 1). Off by default.
 */
export function acsVoteOrchestratorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['on', 'true', '1'].includes((env['RE_ACS_VOTE_ORCHESTRATOR'] ?? '').trim().toLowerCase());
}

/**
 * Mounts the OWASP ACS v0.1.5 Guardian JSON-RPC 2.0 HTTP, ask resolution,
 * parity incident, and latency routes onto Express (#382–#388).
 */
export function mountAcsGuardian(
  app: Express,
  options: MountAcsOptions = {},
): { endpoint: AcsGuardianEndpoint; orchestrator: AcsVoteOrchestrator | null } {
  const policy = options.policy && !('error' in options.policy) ? options.policy : null;
  // The orchestrator decides only with a policy to check the voters against.
  const orchestratorWithoutPolicy = options.useOrchestratorEvaluator === true && !policy && !options.orchestrator;
  const endpoint =
    options.endpoint ??
    (orchestratorWithoutPolicy && !(options.policy && 'error' in options.policy)
      ? guardianEndpointFor({
          error: 'RE_ACS_VOTE_ORCHESTRATOR is on but no per-call policy (RE_ACS_POLICY_PATH) is loaded: the voters\' corpusDigest cannot be checked',
        }, options.guardian)
      : guardianEndpointFor(options.policy, options.guardian));
  // Asks still pending from before a restart, or that the lifecycle has not
  // acknowledged, are registered again (RealityEngine_CI#1187).
  void endpoint.registerPendingAsks().then((r) => {
    if (r.failed.length) console.warn(`ACS asks: ${r.failed.length} not registered with the lifecycle review: ${r.failed.join('; ')}`);
  });
  const orchestrator =
    options.orchestrator ??
    (options.instances
      ? new AcsVoteOrchestrator({
          instances: options.instances,
          policyDigest: policy?.digest,
          instanceKeysSource: instanceKeysFromFile(options.instanceKeysFile),
        })
      : null);

  if (orchestrator) {
    endpoint.setOrchestratorStatusProvider(() => orchestrator.statusJson());
    // The vote orchestrator decides hooks only when asked to (owner, 2026-12-26;
    // RealityEngine_CI#1175). Each voter answers POST /api/engine/process with
    // acsVote, which commits nothing, and signs with its own key; the verdict
    // stands only 5-of-5 verified. Without it the endpoint's own evaluator decides.
    if (options.useOrchestratorEvaluator === true) {
      endpoint.setEvaluator(evaluatorFromOrchestrator(orchestrator));
    }
  }

  app.post('/api/acs', async (req: Request, res: Response) => {
    const reply = await endpoint.handleRpc(req.body);
    const errObj = reply['error'] as { code?: number } | undefined;
    if (errObj?.code === ACS_ERROR_CODES.STARTUP_REFUSED) {
      res.status(503).json(reply);
      return;
    }
    res.status(200).json(reply);
  });

  app.get('/api/acs/status', (_req: Request, res: Response) => {
    res.json(endpoint.statusJson());
  });

  app.get('/api/acs/asks', (req: Request, res: Response) => {
    const statusFilter =
      typeof req.query['status'] === 'string' ? req.query['status'].trim() : undefined;
    res.json(endpoint.listAsks(statusFilter));
  });

  app.post('/api/acs/asks/:id', (req: Request, res: Response) => {
    const id = req.params['id'];
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid id' });
      return;
    }
    // GOV07 (#473): the approver is the authenticated certificate's, never the
    // body's. A body naming someone else is refused, not overridden.
    const identity = (options.approverIdentity ?? approverFromRequest)(req);
    if (!identity.ok) {
      res.status(identity.status).json({ error: identity.error });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body['approver'] !== undefined && body['approver'] !== identity.approver) {
      res.status(403).json({ error: 'approver is taken from the client certificate' });
      return;
    }
    const result = endpoint.resolveAsk(id, { ...body, approver: identity.approver });
    res.status(result.status).json(result.body);
  });

  app.get('/api/acs/incidents', (_req: Request, res: Response) => {
    res.json({ incidents: orchestrator ? orchestrator.listIncidents() : [] });
  });

  app.get('/api/acs/latency', (_req: Request, res: Response) => {
    res.json(orchestrator ? orchestrator.latencySnapshot() : null);
  });

  app.get('/api/acs/audit/:sessionId', (req: Request, res: Response) => {
    const sessionId = req.params['sessionId'];
    if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    const bundle = endpoint.getAuditBundle(sessionId);
    if (!bundle) {
      res.status(404).json({ error: `Unknown ACS session: ${sessionId}` });
      return;
    }
    res.json(bundle);
  });

  return { endpoint, orchestrator };
}
