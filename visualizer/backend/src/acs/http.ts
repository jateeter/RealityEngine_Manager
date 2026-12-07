import type { Express, Request, Response } from 'express';
import { ACS_ERROR_CODES, AcsGuardianEndpoint } from './endpoint.js';

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface MountAcsOptions {
  endpoint?: AcsGuardianEndpoint;
}

/**
 * Mounts the OWASP ACS v0.1.5 Guardian JSON-RPC 2.0 HTTP & ask management
 * routes onto the Visualizer backend Express app (#385–#388).
 */
export function mountAcsGuardian(
  app: Express,
  options: MountAcsOptions = {},
): AcsGuardianEndpoint {
  const endpoint = options.endpoint ?? new AcsGuardianEndpoint();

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

  return endpoint;
}
