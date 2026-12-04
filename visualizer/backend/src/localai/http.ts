// The localAI panel's routes (RealityEngine_Manager#298), under /api/localai-panel:
//
//   GET    /api/localai-panel                       localAI, its collections, last seed, agent tools
//   GET    /api/localai-panel/documents?collection=  each source with chunks and the seed flag
//   POST   /api/localai-panel/documents              {collection, source, text}            paste text
//   POST   /api/localai-panel/documents/file         {collection, filename, contentBase64} upload a file
//   DELETE /api/localai-panel/documents?collection=&source=
//   POST   /api/localai-panel/inspect                {collection, question, k}  top-k chunks with scores
//   POST   /api/localai-panel/agent/turn             {message, systemPrompt?}   one agent turn, its tool calls
//   GET    /api/localai-panel/openclaw/agents        the gateway's agents and the machines they follow
//
// localAI is reached as the instance registry names it; every call is lane TLS
// through the default axios instance (laneTls.installAxios in server.ts).

import axios from 'axios';
import type { Express, Request, Response } from 'express';
import { LocalAiPanel, PanelError, collectionOf, localaiUrl, openclawAgents, openclawConfig, type Http } from './panel.js';

const keep = { validateStatus: () => true, timeout: 30_000 };
// An agent turn runs the model, possibly several tool rounds.
const TURN_TIMEOUT_MS = 300_000;
// The file upload body is JSON with base64 content, under express.json's 10 MB.
const MAX_FILE_BYTES = 7 * 1024 * 1024;

export const axiosHttp: Http = {
  get: async (url, headers) => { const r = await axios.get(url, { ...keep, headers }); return { status: r.status, data: r.data }; },
  post: async (url, body, headers) => {
    const r = await axios.post(url, body, { ...keep, headers, timeout: url.endsWith('/graph/agent') ? TURN_TIMEOUT_MS : keep.timeout });
    return { status: r.status, data: r.data };
  },
  postForm: async (url, form) => { const r = await axios.post(url, form, { ...keep, timeout: 120_000 }); return { status: r.status, data: r.data }; },
  delete: async url => { const r = await axios.delete(url, keep); return { status: r.status, data: r.data }; },
};

type Services = () => Record<string, { url?: string }> | undefined;

export function mountLocalAiPanel(app: Express, services: Services, http: Http = axiosHttp): LocalAiPanel {
  const panel = new LocalAiPanel(http, () => localaiUrl(services()));
  const route = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req));
    } catch (e: any) {
      const status = e instanceof PanelError ? e.status : 500;
      res.status(status).json({ error: String(e?.message ?? e) });
    }
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  app.get('/api/localai-panel', route(() => panel.overview()));
  app.get('/api/localai-panel/documents', route(req => panel.documents(collectionOf(req.query.collection))));
  app.post('/api/localai-panel/documents', route(req =>
    panel.addText(collectionOf(req.body?.collection), str(req.body?.text), str(req.body?.source))));
  app.post('/api/localai-panel/documents/file', route(async req => {
    const content = Buffer.from(str(req.body?.contentBase64), 'base64');
    if (!content.length) throw new PanelError(400, 'the file is empty');
    if (content.length > MAX_FILE_BYTES) throw new PanelError(413, `the file is over ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    return panel.addFile(collectionOf(req.body?.collection), str(req.body?.filename), content);
  }));
  app.delete('/api/localai-panel/documents', route(req =>
    panel.remove(collectionOf(req.query.collection), str(req.query.source))));
  app.post('/api/localai-panel/inspect', route(req =>
    panel.inspect(collectionOf(req.body?.collection), str(req.body?.question), Number(req.body?.k ?? 5))));
  app.post('/api/localai-panel/agent/turn', route(req =>
    panel.agentTurn(str(req.body?.message), str(req.body?.systemPrompt) || undefined)));
  app.get('/api/localai-panel/openclaw/agents', route(() => openclawAgents(http, openclawConfig(services()))));
  return panel;
}
