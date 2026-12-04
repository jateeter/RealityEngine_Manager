// The localAI management panel (RealityEngine_Manager#298): what localAIStack
// answers from (its RAG collections) and who acts on its behalf (its agent graph
// and the OpenClaw gateway's agents).
//
// localAI serves every engine in the instance registry (RealityEngine_CI#518), so
// what this panel shows is per universe, not per engine. Its address is the
// instance registry's `services.localai_api`, then LOCAL_AI_API_URL; nothing is
// called from the browser directly.
//
// The OpenClaw agents are read from the gateway's own config (openclaw.json in
// OPENCLAW_STATE_DIR) and each agent's workspace binding (oc-agent.json, which
// names the machine the agent follows). Whether the gateway serves one now is
// its /v1/models listing (`openclaw/<agentId>`), when a gateway token is given.

import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface Http {
  get(url: string, headers?: Record<string, string>): Promise<{ status: number; data: any }>;
  post(url: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; data: any }>;
  postForm(url: string, form: FormData): Promise<{ status: number; data: any }>;
  delete(url: string): Promise<{ status: number; data: any }>;
}

export const COLLECTIONS = ['localai_docs', 'health_docs'] as const;
export type Collection = typeof COLLECTIONS[number];

/** A collection the panel may address, or the default; throws on any other. */
export function collectionOf(v: unknown): Collection {
  if (v === undefined || v === null || v === '') return 'localai_docs';
  if ((COLLECTIONS as readonly string[]).includes(String(v))) return String(v) as Collection;
  throw new PanelError(400, `unknown collection '${v}': one of ${COLLECTIONS.join(', ')}`);
}

export class PanelError extends Error {
  constructor(public status: number, message: string, public body?: unknown) { super(message); }
}

/** localAI's base URL: the instance registry's localai_api service, then the environment. */
export function localaiUrl(services: Record<string, { url?: string }> | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const url = services?.localai_api?.url || env.LOCAL_AI_API_URL || env.LOCALAI_URL || '';
  return url ? url.replace(/\/+$/, '') : null;
}

/** A localAI call; a non-2xx answer becomes a PanelError carrying localAI's own status and detail. */
async function call(p: Promise<{ status: number; data: any }>, what: string) {
  let r;
  try { r = await p; } catch (e: any) { throw new PanelError(502, `localAI ${what}: ${e?.message ?? e}`); }
  if (r.status < 200 || r.status >= 300) {
    const detail = typeof r.data?.detail === 'string' ? r.data.detail : JSON.stringify(r.data ?? '').slice(0, 300);
    throw new PanelError(r.status === 404 || r.status === 400 ? r.status : 502, `localAI ${what}: ${r.status} ${detail}`, r.data);
  }
  return r.data;
}

const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

export class LocalAiPanel {
  constructor(private http: Http, private base: () => string | null) {}

  private url(path: string): string {
    const b = this.base();
    if (!b) throw new PanelError(503, 'no localAI: the instance registry names no localai_api service and LOCAL_AI_API_URL is unset');
    return b + path;
  }

  /** The panel's header: the embedder, each collection, the last seed and the agent's tools. */
  async overview() {
    const [status, tools] = await Promise.allSettled([
      call(this.http.get(this.url('/rag/status')), 'status'),
      call(this.http.get(this.url('/graph/agent/tools')), 'agent tools'),
    ]);
    const val = (s: PromiseSettledResult<any>) => (s.status === 'fulfilled' ? s.value : null);
    const err = (s: PromiseSettledResult<any>) => (s.status === 'rejected' ? String(s.reason?.message ?? s.reason) : null);
    if (status.status === 'rejected' && (status.reason as PanelError)?.status === 503) throw status.reason;
    return { localai: this.base(), status: val(status), statusError: err(status), agent: val(tools), agentError: err(tools) };
  }

  async documents(collection: Collection) {
    return call(this.http.get(this.url(`/rag/documents?${q({ collection })}`)), 'documents');
  }

  async addText(collection: Collection, text: string, source: string) {
    if (!text.trim()) throw new PanelError(400, 'text is empty');
    if (!source.trim()) throw new PanelError(400, 'a source name is required');
    return call(this.http.post(this.url(`/rag/ingest/text?${q({ collection })}`), { text, source: source.trim() }), 'ingest');
  }

  async addFile(collection: Collection, filename: string, content: Buffer) {
    if (!filename.trim()) throw new PanelError(400, 'a file name is required');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(content)]), filename.trim());
    return call(this.http.postForm(this.url(`/rag/ingest/file?${q({ collection })}`), form), 'ingest');
  }

  async remove(collection: Collection, source: string) {
    if (!source) throw new PanelError(400, 'source is required');
    return call(this.http.delete(this.url(`/rag/documents?${q({ collection, source })}`)), 'remove');
  }

  async inspect(collection: Collection, question: string, k: number) {
    if (!question.trim()) throw new PanelError(400, 'question is empty');
    const kk = Math.max(1, Math.min(50, Math.floor(Number.isFinite(k) ? k : 5)));
    return call(this.http.post(this.url('/rag/inspect'), { question, collection, k: kk }), 'inspect');
  }

  /** One agent turn. It lights localai/agent* on every engine, as any turn does. */
  async agentTurn(message: string, systemPrompt?: string) {
    if (!message.trim()) throw new PanelError(400, 'message is empty');
    return call(this.http.post(this.url('/graph/agent'),
      { messages: [{ role: 'user', content: message }], ...(systemPrompt ? { system_prompt: systemPrompt } : {}) }), 'agent turn');
  }
}

// ── OpenClaw agents ─────────────────────────────────────────────────────────

export interface OpenClawAgent {
  id: string;
  name: string | null;
  model: string | null;
  /** The machine the agent follows, from its workspace's oc-agent.json. */
  machine: { id: string; name: string | null; domain: string | null } | null;
  /** The agent id is the slug cut to 64 characters with a hash suffix (localOpenClawStack#76). */
  idShortened: boolean;
  /** A per-clone workflow agent (localOpenClawStack#91), not a corpus behavior. */
  clone: boolean;
  /** Whether the gateway serves it now; null when the gateway was not asked. */
  loaded: boolean | null;
}

export interface OpenClawConfig {
  stateDir: string;
  gatewayUrl: string | null;
  token: string | null;
}

export function openclawConfig(services: Record<string, { url?: string }> | undefined, env: NodeJS.ProcessEnv = process.env): OpenClawConfig {
  const stateDir = env.OPENCLAW_STATE_DIR || join(homedir(), '.realityengine', 'openclaw');
  const tokenFile = env.OPENCLAW_GATEWAY_TOKEN_FILE || env.INSTANTIATION_OPENCLAW_TOKEN_FILE || '';
  let token: string | null = env.OPENCLAW_GATEWAY_TOKEN || null;
  if (!token && tokenFile && existsSync(tokenFile)) token = readFileSync(tokenFile, 'utf8').trim() || null;
  const gatewayUrl = services?.openclaw_gateway?.url || env.INSTANTIATION_OPENCLAW_URL || null;
  return { stateDir, gatewayUrl: gatewayUrl ? gatewayUrl.replace(/\/+$/, '') : null, token };
}

/** The agents in openclaw.json, each with the machine its workspace binds it to. */
export function readOpenClawAgents(stateDir: string): { agents: OpenClawAgent[]; config: string } {
  const config = join(stateDir, 'openclaw.json');
  if (!existsSync(config)) throw new PanelError(404, `no OpenClaw config at ${config}`);
  const c = JSON.parse(readFileSync(config, 'utf8'));
  const a = c?.agents ?? {};
  const raw: any[] = a.entries && typeof a.entries === 'object'
    ? Object.entries(a.entries).map(([id, v]) => ({ ...(v as object), id }))
    : Array.isArray(a.list) ? a.list : [];
  const agents = raw.map((e): OpenClawAgent => {
    const model = typeof e.model === 'string' ? e.model : (e.model?.primary ?? null);
    let machine: OpenClawAgent['machine'] = null;
    const ws = typeof e.workspace === 'string' ? e.workspace : '';
    if (ws && existsSync(join(ws, 'oc-agent.json'))) {
      try {
        const m = JSON.parse(readFileSync(join(ws, 'oc-agent.json'), 'utf8'))?.machine;
        if (m?.id) machine = { id: String(m.id), name: m.name ?? null, domain: m.domain ?? null };
      } catch { /* an unreadable binding shows as no machine */ }
    }
    return {
      id: String(e.id), name: e.name ?? e.identity?.name ?? null, model, machine,
      idShortened: String(e.id).length === 64 && /-[0-9a-f]{8}$/.test(String(e.id)),
      clone: /[\\/]clones[\\/]/.test(ws), loaded: null,
    };
  });
  return { agents: agents.sort((x, y) => x.id.localeCompare(y.id)), config };
}

/** The agents, marked with what the gateway serves when it can be asked. */
export async function openclawAgents(http: Http, cfg: OpenClawConfig) {
  const { agents, config } = readOpenClawAgents(cfg.stateDir);
  let gateway: { url: string | null; asked: boolean; error: string | null; served: number | null } =
    { url: cfg.gatewayUrl, asked: false, error: null, served: null };
  if (cfg.gatewayUrl && cfg.token) {
    gateway.asked = true;
    try {
      const r = await http.get(`${cfg.gatewayUrl}/v1/models`, { authorization: `Bearer ${cfg.token}` });
      if (r.status !== 200) throw new Error(`gateway /v1/models: ${r.status}`);
      const ids = new Set<string>(((r.data?.data ?? []) as { id: string }[]).map(m => m.id));
      gateway.served = ids.size;
      for (const ag of agents) ag.loaded = ids.has(`openclaw/${ag.id}`) || ids.has(ag.id);
    } catch (e: any) {
      gateway.error = String(e?.message ?? e);
    }
  } else {
    gateway.error = !cfg.gatewayUrl ? 'no gateway in the instance registry' : 'no gateway token (OPENCLAW_GATEWAY_TOKEN_FILE)';
  }
  return { config, gateway, agents };
}
