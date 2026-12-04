// The Universe view's routes, under /api/universe (read only):
//
//   GET /api/universe                   every instance: status, clocks, corpus size, PE step and input-space fill
//   GET /api/universe/:id/machines      one instance's machine corpus as loaded, with active events per machine
//   GET /api/universe/:id/perception    one instance's input space (set cells), PE sources and RE active events
//
// Instances come from the instance registry; every engine call is lane TLS
// through the default axios instance (laneTls.installAxios in server.ts).

import axios from 'axios';
import type { Express, Request, Response } from 'express';
import { UniversePanel, type Http, type Instance } from './panel.js';

const keep = { validateStatus: () => true, timeout: 15_000 };

export const axiosHttp: Http = {
  get: async url => { const r = await axios.get(url, keep); return { status: r.status, data: r.data }; },
};

export function mountUniverse(app: Express, instances: () => Instance[], http: Http = axiosHttp): UniversePanel {
  const panel = new UniversePanel(http, instances);
  const route = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try { res.json(await fn(req)); }
    catch (e: any) { res.status(Number(e?.status) || 502).json({ error: String(e?.message ?? e) }); }
  };
  app.get('/api/universe', route(() => panel.summary()));
  app.get('/api/universe/:id/machines', route(req => panel.machinesOf(String(req.params.id))));
  app.get('/api/universe/:id/perception', route(req => panel.perceptionOf(String(req.params.id))));
  return panel;
}
