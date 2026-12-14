// The instantiation component's HTTP side: its clients for the lifecycle
// service and the engine instances, and the routes Manager serves
// (localAssetStorageStack ROADMAP phase 9).
//
// Every call is lane TLS: the default axios instance carries the lane's mTLS
// agent for internal peers (laneTls.installAxios in server.ts).
import axios, { type AxiosInstance } from 'axios';
import type { Express, Request, Response } from 'express';
import { readFileSync } from 'fs';
import { SimulatedAgent, type AgentDriver, type AgentLifecycle } from './agents.js';
import { InstantiationController, type Clone, type Engines, type Lifecycle, type Reply } from './controller.js';
import type { TemplateMachine } from './successor.js';
import { OpenClawAgent, cliCloneAgents, httpGateway } from './openclaw.js';
import { A2AAgent, httpA2AClient } from './a2a.js';

const keep = { validateStatus: () => true };
const reply = <T>(r: { status: number; data: unknown }): Reply<T> => ({ status: r.status, body: r.data as T });

export function httpLifecycle(baseUrl: string, engineToken: string, client: AxiosInstance = axios): Lifecycle & AgentLifecycle {
  const url = (p: string) => new URL(p, baseUrl).href;
  const engine = { headers: { authorization: `Bearer ${engineToken}` }, ...keep };
  const agent = (capability: string) => ({ headers: { authorization: `Bearer ${capability}` }, ...keep });
  return {
    async openFrames() {
      const r = await client.get(url('/frames?status=open'), engine);
      if (r.status !== 200) throw new Error(`lifecycle GET /frames: ${r.status}`);
      return (r.data as { frames: never[] }).frames;
    },
    async liveLanes() {
      const r = await client.get(url('/lanes'), engine);
      if (r.status !== 200) throw new Error(`lifecycle GET /lanes: ${r.status}`);
      return (r.data as { live: never[] }).live;
    },
    resume: async (f, k, generation) => reply(await client.post(url(`/frames/${f}/continuations/${k}/resume`), { generation }, engine)),
    capability: async (f, k) => reply(await client.post(url(`/frames/${f}/continuations/${k}/capability`), {}, engine)),
    lanes: async (f, clone: Clone) => reply(await client.post(url(`/frames/${f}/clones`), clone, engine)),
    freeLanes: async (f, cloneId, g) => reply(await client.delete(url(`/frames/${f}/clones/${encodeURIComponent(cloneId)}?generation=${g}`), engine)),
    capture: async (f, body) => reply(await client.post(url(`/frames/${f}/continuations`), body, engine)),
    close: async (f) => reply(await client.post(url(`/frames/${f}/close`), {}, engine)),
    fail: async (f, k, reason, attempts) => reply(await client.post(url(`/frames/${f}/continuations/${k}/fail`), { reason, attempts }, engine)),
    // The agent's side: its capability, nothing else.
    async frame(f, capability) {
      const r = await client.get(url(`/frames/${f}`), agent(capability));
      if (r.status !== 200) throw new Error(`frame ${f}: ${r.status}`);
      return r.data as never;
    },
    async readDocument(uri, capability) {
      const r = await client.get(url(`/pod?url=${encodeURIComponent(uri)}`), { ...agent(capability), responseType: 'arraybuffer' });
      if (r.status !== 200) throw new Error(`/pod ${uri}: ${r.status}`);
      return Buffer.from(r.data as ArrayBuffer);
    },
    async writeReturn(f, capability, value) {
      const r = await client.put(url(`/frames/${f}/return`), { return: value }, agent(capability));
      if (r.status !== 200) throw new Error(`return ${f}: ${r.status} ${JSON.stringify(r.data)}`);
    }
  };
}

export interface RegistryInstance { id: string; re_url: string; status?: string }

export function httpEngines(instances: () => RegistryInstance[], client: AxiosInstance = axios): Engines {
  const re = (engineId: string) => {
    const i = instances().find((x) => x.id === engineId && (x.status ?? 'running') === 'running');
    if (!i) throw new Error(`engine instance ${engineId} is not in the instance registry`);
    return i.re_url;
  };
  return {
    clone: async (e, t, asset, envelope) =>
      reply(await client.post(`${re(e)}/api/engine/clone/machine/${encodeURIComponent(t)}?asset=${encodeURIComponent(asset)}&envelope=${encodeURIComponent(envelope)}`, undefined, keep)),
    recycle: async (e, cloneId, g) =>
      reply(await client.post(`${re(e)}/api/engine/recycle/machine/${encodeURIComponent(cloneId)}?generation=${g}`, undefined, keep)),
    async machine(e, id) {
      const r = await client.get(`${re(e)}/api/machines/${encodeURIComponent(id)}`, keep);
      if (r.status !== 200) throw new Error(`machine ${id} on ${e}: ${r.status}`);
      return (r.data as { machine: TemplateMachine }).machine;
    }
  };
}

/** A clone as an engine reports it (GET /api/engine/clones); the template is its machineId. */
export interface BandClone { machineId: string }

/**
 * Every running engine instance's clone band, as the engine itself reports it
 * (GET /api/engine/clones): the clones Manager's workflow steps hold and any
 * other made through the clone routes. null where the instance did not answer.
 */
export async function engineBands(instances: () => RegistryInstance[], client: AxiosInstance = axios): Promise<Record<string, BandClone[] | null>> {
  const out: Record<string, BandClone[] | null> = {};
  await Promise.all(instances().filter((i) => (i.status ?? 'running') === 'running' && i.re_url).map(async (i) => {
    try {
      const r = await client.get(`${i.re_url}/api/engine/clones`, { ...keep, timeout: 5000 });
      out[i.id] = r.status === 200 ? ((r.data as { clones?: BandClone[] }).clones ?? []) : null;
    } catch {
      out[i.id] = null;
    }
  }));
  return out;
}

/**
 * Prometheus lines for the asset-workflow dashboard (RealityEngine_CI#723).
 * Live clones and pool use come from the engines' bands, so a clone made
 * outside a workflow step counts too; the step clones, queue and outcomes are
 * the component's own, present only when it is enabled.
 */
export function metricsText(c: InstantiationController | null, bands: Record<string, BandClone[] | null> = {}): string {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  const lines: string[] = [];
  const engines = Object.keys(bands).sort();
  const live: Record<string, number> = {};
  for (const e of engines) for (const clone of bands[e] ?? []) {
    const k = `${e}|${clone.machineId}`;
    live[k] = (live[k] ?? 0) + 1;
  }
  lines.push(
    '# HELP re_instantiation_band_read Whether the engine instance answered GET /api/engine/clones at this scrape.',
    '# TYPE re_instantiation_band_read gauge',
    ...engines.map((e) => `re_instantiation_band_read{engine="${esc(e)}"} ${bands[e] ? 1 : 0}`),
    '# HELP re_instantiation_live_clones Live clones in each engine instance band, by template, as the engine reports them.',
    '# TYPE re_instantiation_live_clones gauge',
    ...Object.entries(live).sort().map(([k, n]) => {
      const [engine, template] = k.split('|');
      return `re_instantiation_live_clones{engine="${esc(engine)}",template="${esc(template)}"} ${n}`;
    }),
    '# HELP re_instantiation_pool_use Live clones per engine instance, of the 1024 blocks in its clone band.',
    '# TYPE re_instantiation_pool_use gauge',
    ...engines.filter((e) => bands[e]).map((e) => `re_instantiation_pool_use{engine="${esc(e)}"} ${((bands[e] as BandClone[]).length / 1024).toFixed(6)}`)
  );
  if (c) {
    const s = c.status();
    lines.push(
      '# HELP re_instantiation_queue_depth Workflow steps waiting for a clone (FIFO).',
      '# TYPE re_instantiation_queue_depth gauge',
      `re_instantiation_queue_depth ${s.queue.length}`,
      '# HELP re_instantiation_step_clones Clones held by workflow steps this component is running, by engine instance and template.',
      '# TYPE re_instantiation_step_clones gauge',
      ...Object.entries(s.liveByTemplate).map(([k, n]) => {
        const [engine, template] = k.split('|');
        return `re_instantiation_step_clones{engine="${esc(engine)}",template="${esc(template)}"} ${n}`;
      }),
      '# HELP re_instantiation_steps_total Workflow steps by outcome.',
      '# TYPE re_instantiation_steps_total counter',
      ...Object.entries(s.counts).filter(([o]) => o !== 'retried').map(([o, n]) => `re_instantiation_steps_total{outcome="${o}"} ${n}`),
      '# HELP re_instantiation_agent_retries_total Failed agent turns retried within their step (Manager#346).',
      '# TYPE re_instantiation_agent_retries_total counter',
      `re_instantiation_agent_retries_total ${s.counts.retried}`
    );
  }
  return `${lines.join('\n')}\n`;
}

export interface InstantiationConfig {
  enabled: boolean;
  lifecycleUrl: string;
  engineToken: string;
  pollMs: number;
  agent: string;
  /** A failed agent turn's retries in its step, and the first backoff (doubling) (Manager#346). */
  agentRetries: number;
  agentRetryBackoffMs: number;
  /** INSTANTIATION_AGENT=openclaw (ROADMAP phase 8): the gateway and localOpenClawStack's clone-agents CLI. */
  openclaw: { gatewayUrl: string; token: string; cli: string };
  /** INSTANTIATION_AGENT=a2a (GOV-R21, GOV-R27): localLangChainStack A2A v1.0 service. */
  a2a: { baseUrl: string; timeoutMs: number; behaviorMap: Record<string, string> };
}

function parseBehaviorMap(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
      return out;
    }
  } catch { /* fall through */ }
  return {};
}

export function instantiationConfig(env: NodeJS.ProcessEnv = process.env): InstantiationConfig {
  const tokenFile = env.LIFECYCLE_ENGINE_TOKEN_FILE;
  return {
    enabled: env.INSTANTIATION_ENABLED === 'true',
    lifecycleUrl: env.LIFECYCLE_URL ?? '',
    engineToken: tokenFile ? readFileSync(tokenFile, 'utf8').trim() : (env.LIFECYCLE_ENGINE_TOKEN ?? ''),
    pollMs: Number(env.INSTANTIATION_POLL_MS ?? 2000),
    agent: env.INSTANTIATION_AGENT ?? 'simulated',
    agentRetries: Number(env.INSTANTIATION_AGENT_RETRIES ?? 2),
    agentRetryBackoffMs: Number(env.INSTANTIATION_AGENT_RETRY_BACKOFF_MS ?? 5000),
    // Names of its own: OPENCLAW_GATEWAY_URL is the PE integrations' ACP
    // gateway, a ws(s) URL. Its http(s) form is the fallback (the gateway serves
    // both on one port).
    openclaw: {
      gatewayUrl: env.INSTANTIATION_OPENCLAW_URL || (env.OPENCLAW_GATEWAY_URL ?? '').replace(/^ws(s?):/, 'http$1:'),
      token: env.INSTANTIATION_OPENCLAW_TOKEN_FILE ? readFileSync(env.INSTANTIATION_OPENCLAW_TOKEN_FILE, 'utf8').trim()
        : (env.INSTANTIATION_OPENCLAW_TOKEN || env.OPENCLAW_GATEWAY_TOKEN || ''),
      cli: env.OPENCLAW_CLONE_AGENTS ?? ''
    },
    a2a: {
      baseUrl: env.INSTANTIATION_A2A_URL || env.A2A_BASE_URL || env.LANGCHAIN_A2A_URL || '',
      timeoutMs: Number(env.INSTANTIATION_A2A_TIMEOUT_MS ?? 300_000),
      behaviorMap: parseBehaviorMap(env.INSTANTIATION_A2A_BEHAVIORS)
    }
  };
}

/**
 * Serves the routes and, when enabled, runs the component. The clone,
 * recycle and clones routes pass through to the named engine instance,
 * resolved from the instance registry; nothing else answers for it.
 */
export function mountInstantiation(app: Express, instances: () => RegistryInstance[], config: InstantiationConfig, client: AxiosInstance = axios) {
  const engines = httpEngines(instances, client);
  let controller: InstantiationController | null = null;
  if (config.enabled) {
    if (!config.lifecycleUrl || !config.engineToken) throw new Error('INSTANTIATION_ENABLED needs LIFECYCLE_URL and LIFECYCLE_ENGINE_TOKEN');
    const lifecycle = httpLifecycle(config.lifecycleUrl, config.engineToken, client);
    const drivers: Record<string, () => AgentDriver> = {
      simulated: () => new SimulatedAgent(lifecycle),
      openclaw: () => {
        const o = config.openclaw;
        if (!o.gatewayUrl || !o.token || !o.cli) throw new Error('INSTANTIATION_AGENT=openclaw needs INSTANTIATION_OPENCLAW_URL (or OPENCLAW_GATEWAY_URL), INSTANTIATION_OPENCLAW_TOKEN(_FILE) and OPENCLAW_CLONE_AGENTS');
        return new OpenClawAgent(lifecycle, cliCloneAgents(o.cli), httpGateway(o.gatewayUrl, o.token, client));
      },
      a2a: () => {
        const a = config.a2a;
        if (!a.baseUrl) throw new Error('INSTANTIATION_AGENT=a2a needs INSTANTIATION_A2A_URL (or A2A_BASE_URL / LANGCHAIN_A2A_URL)');
        return new A2AAgent(lifecycle, httpA2AClient(a.baseUrl, client, a.timeoutMs), { behaviorMap: a.behaviorMap });
      }
    };
    const make = drivers[config.agent];
    if (!make) throw new Error(`INSTANTIATION_AGENT ${config.agent} is not one of ${Object.keys(drivers).join(', ')}`);
    controller = new InstantiationController({ lifecycle, engines, agent: make(),
      agentRetries: config.agentRetries, agentRetryBackoffMs: config.agentRetryBackoffMs });
    const c = controller;
    const loop = async () => {
      try { await c.tick(); } catch (e) { console.error(`instantiation: ${(e as Error).message}`); }
      setTimeout(loop, config.pollMs).unref();
    };
    setTimeout(loop, 0).unref();
    console.log(`Instantiation: enabled (lifecycle ${config.lifecycleUrl}, agent ${config.agent}, every ${config.pollMs} ms)`);
  }

  const pass = async (res: Response, run: () => Promise<Reply>) => {
    try { const r = await run(); res.status(r.status).json(r.body); }
    catch (e) { res.status(404).json({ error: (e as Error).message }); }
  };
  app.get('/api/instantiation/status', (_req: Request, res: Response) => {
    res.json({ enabled: config.enabled, agent: config.agent, ...(controller ? controller.status() : {}) });
  });
  app.get('/api/instantiation/metrics', async (_req: Request, res: Response) => {
    res.type('text/plain; version=0.0.4').send(metricsText(controller, await engineBands(instances, client)));
  });
  app.get('/api/engine/:id/clones', (req: Request, res: Response) => pass(res, async () => {
    const url = instances().find((x) => x.id === req.params.id)?.re_url;
    if (!url) throw new Error(`engine instance ${req.params.id} is not in the instance registry`);
    return reply(await client.get(`${url}/api/engine/clones`, keep));
  }));
  app.post('/api/engine/:id/clone/machine/:machineId', (req: Request, res: Response) => pass(res, () =>
    engines.clone(String(req.params.id), String(req.params.machineId), String(req.query.asset ?? ''), String(req.query.envelope ?? ''))));
  app.post('/api/engine/:id/recycle/machine/:cloneId', (req: Request, res: Response) => pass(res, async () => {
    const url = instances().find((x) => x.id === req.params.id)?.re_url;
    if (!url) throw new Error(`engine instance ${req.params.id} is not in the instance registry`);
    const g = req.query.generation === undefined ? '' : `?generation=${encodeURIComponent(String(req.query.generation))}`;
    return reply(await client.post(`${url}/api/engine/recycle/machine/${encodeURIComponent(String(req.params.cloneId))}${g}`, undefined, keep));
  }));
  return controller;
}
