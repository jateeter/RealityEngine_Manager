import type { Express, Request, Response } from 'express';
import { ACS_ERROR_CODES, AcsGuardianEndpoint } from './endpoint.js';
import {
  AcsVoteOrchestrator,
  evaluatorFromOrchestrator,
  type QuorumEngineInstance,
} from './orchestrator.js';

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface MountAcsOptions {
  endpoint?: AcsGuardianEndpoint;
  orchestrator?: AcsVoteOrchestrator;
  instances?: () => QuorumEngineInstance[];
  useOrchestratorEvaluator?: boolean;
}

/**
 * Mounts the OWASP ACS v0.1.5 Guardian JSON-RPC 2.0 HTTP, ask resolution,
 * parity incident, and latency routes onto Express (#382–#388).
 */
export function mountAcsGuardian(
  app: Express,
  options: MountAcsOptions = {},
): { endpoint: AcsGuardianEndpoint; orchestrator: AcsVoteOrchestrator | null } {
  const endpoint = options.endpoint ?? new AcsGuardianEndpoint();
  const orchestrator =
    options.orchestrator ??
    (options.instances ? new AcsVoteOrchestrator({ instances: options.instances }) : null);

  if (orchestrator) {
    endpoint.setOrchestratorStatusProvider(() => orchestrator.statusJson());
    // Endpoint === vote orchestrator by default (fail-closed); only an explicit
    // `useOrchestratorEvaluator: false` opts out in isolated unit tests.
    if (options.useOrchestratorEvaluator !== false) {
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
    const result = endpoint.resolveAsk(id, (req.body ?? {}) as Record<string, unknown>);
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
