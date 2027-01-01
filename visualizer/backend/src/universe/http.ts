// Read-only Universe view HTTP routes (RealityEngine_Manager#393):
//
//   GET /api/universe                  summary of every registered engine (voters & followers)
//   GET /api/universe/:id/machines     loaded corpus, input/output regions, active/matched events, ISRE history
//   GET /api/universe/:id/perception   PE assembled input space and source regions
//
// Strictly read-only: any non-GET method under /api/universe returns 405 Method Not Allowed.
// Every upstream call uses the default axios instance with lane mTLS (laneTls.installAxios).

import axios from 'axios';
import type { Express, Request, Response } from 'express';
import { UniverseError, UniversePanel, type UniverseHttp, type UniverseRegistryInstance } from './panel.js';

const READ_OPTS = { validateStatus: () => true, timeout: 10_000 };

export const axiosUniverseHttp: UniverseHttp = {
  get: async (url: string, opts?: { timeoutMs?: number }) => {
    const r = await axios.get(url, opts?.timeoutMs === undefined ? READ_OPTS : { ...READ_OPTS, timeout: opts.timeoutMs });
    return { status: r.status, data: r.data };
  },
};

export function mountUniversePanel(
  app: Express,
  instances: () => readonly UniverseRegistryInstance[],
  http: UniverseHttp = axiosUniverseHttp,
): UniversePanel {
  const panel = new UniversePanel(http, instances);

  const handle = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req));
    } catch (e: any) {
      if (e instanceof UniverseError) {
        res.status(e.status).json({ error: e.message, ...(e.detail ?? {}) });
        return;
      }
      res.status(500).json({ error: String(e?.message ?? e) });
    }
  };

  // Enforce strictly read-only contract: no route under /api/universe may write or reset an engine.
  app.use('/api/universe', (req: Request, res: Response, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      next();
      return;
    }
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'Universe routes are read-only (GET only)' });
  });

  app.get('/api/universe', handle(() => panel.overview()));
  app.get('/api/universe/:id/machines', handle((req) => panel.machines(String(req.params.id ?? ''))));
  app.get('/api/universe/:id/perception', handle((req) => panel.perception(String(req.params.id ?? ''))));

  return panel;
}
