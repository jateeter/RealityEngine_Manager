// The Universe view's backend (RealityEngine_Manager#393): every instance the
// instance registry holds, voters and followers, read side by side.
//
//   summary     per instance: status, clocks, machine count by category, the PE's
//               step, dimension, sources and how many input-space cells are set
//   machines    per instance: its machine corpus as loaded, each machine's input
//               and output regions and how many of its events are active
//   perception  per instance: the PE's assembled input space (sparse), its
//               sources' regions, and the RE's active and just-matched events
//
// Read only: nothing here drives an engine. Engines in a deployment commonly
// carry different corpora, so differences are shown, never judged
// (ENGINEERING_CONTRACT: runtime code never requires engines to agree).

export interface Instance { id: string; runtime: string; re_url: string; pe_url?: string; status?: string; role?: string }
export interface Reply { status: number; data: any }
export interface Http { get(url: string): Promise<Reply> }

export const VOTERS = new Set(['cpp', 'lsp', 'scala']);
export const roleOf = (i: Instance) => i.role ?? (VOTERS.has(i.runtime) ? 'voter' : 'follower');
const trim = (u: string) => u.replace(/\/+$/, '');

/** Most cells a perception reply carries; the count of set cells is always exact. */
export const MAX_CELLS = 20_000;
/** Most ISRE history entries a perception reply carries. */
export const MAX_HISTORY = 25;

async function json(http: Http, url: string): Promise<any> {
  const r = await http.get(url);
  if (r.status !== 200) throw new Error(`${url.replace(/^https?:\/\/[^/]+/, '')} answered ${r.status}`);
  return r.data;
}

/** A settled read: the value, or the error's message. */
async function settle<T>(p: Promise<T>): Promise<{ value: T | null; error: string | null }> {
  try { return { value: await p, error: null }; } catch (e: any) { return { value: null, error: String(e?.message ?? e) }; }
}

export const categoryOf = (m: any): string =>
  String(m?.metadata?.domain ?? m?.metadata?.category ?? m?.category ?? 'uncategorised');

const region = (r: any): { offset: number; length: number } | null =>
  r && Number.isFinite(Number(r.offset)) && Number.isFinite(Number(r.length)) ? { offset: Number(r.offset), length: Number(r.length) } : null;

/** One machine as the view lists it. */
export function machineRow(m: any, active: Map<string, { active: number; matched: number }>) {
  const a = active.get(String(m?.id)) ?? { active: 0, matched: 0 };
  return {
    id: String(m?.id ?? ''),
    name: String(m?.name ?? m?.id ?? ''),
    category: categoryOf(m),
    input: region(m?.perceptualMapping?.input),
    output: region(m?.perceptualMapping?.output),
    sequences: Number(m?.sequenceCount ?? (Array.isArray(m?.sequences) ? m.sequences.length : 0)),
    events: Number(m?.totalEvents ?? 0),
    activeEvents: a.active,
    justMatched: a.matched,
  };
}

/** The RE's active events, counted per machine. */
export function activeByMachine(events: any[]): Map<string, { active: number; matched: number }> {
  const out = new Map<string, { active: number; matched: number }>();
  for (const e of events) {
    const id = String(e?.machineId ?? '');
    const row = out.get(id) ?? { active: 0, matched: 0 };
    row.active += 1;
    if (e?.vector?.wasJustMatched) row.matched += 1;
    out.set(id, row);
  }
  return out;
}

const cellValue = (e: any): number => {
  const v = typeof e === 'object' && e !== null ? e.value : e;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** The assembled vector as its set cells: [index, value] pairs, first MAX_CELLS. */
export function sparse(vector: unknown, max = MAX_CELLS): { set: number; cells: [number, number][]; truncated: boolean } {
  const cells: [number, number][] = [];
  let set = 0;
  if (Array.isArray(vector)) {
    vector.forEach((e, i) => {
      const v = cellValue(e);
      if (v !== 0) { set += 1; if (cells.length < max) cells.push([i, v]); }
    });
  }
  return { set, cells, truncated: set > cells.length };
}

export function sourceRow(s: any) {
  return {
    id: String(s?.id ?? ''),
    name: String(s?.name ?? s?.id ?? ''),
    type: String(s?.type ?? ''),
    active: s?.active !== false && s?.enabled !== false,
    machineId: s?.machineId ? String(s.machineId) : null,
    region: region(s?.region),
  };
}

const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));

export class UniversePanel {
  constructor(private http: Http, private instances: () => Instance[]) {}

  find(id: string): Instance {
    const inst = this.instances().find(i => i.id === id);
    if (!inst) throw Object.assign(new Error(`no instance ${id} in the instance registry`), { status: 404 });
    return inst;
  }

  private machines(inst: Instance) { return json(this.http, `${trim(inst.re_url)}/api/machines`).then(d => (Array.isArray(d) ? d : d?.machines ?? []) as any[]); }
  private active(inst: Instance) { return json(this.http, `${trim(inst.re_url)}/api/engine/active`).then(d => (d?.activeEvents ?? []) as any[]); }
  private peState(inst: Instance) {
    if (!inst.pe_url) return Promise.reject(new Error('no PE in the instance registry'));
    return json(this.http, `${trim(inst.pe_url)}/api/state`);
  }

  async summary() {
    const rows = await Promise.all(this.instances().map(async inst => {
      const base = { id: inst.id, runtime: inst.runtime, role: roleOf(inst), status: inst.status ?? null };
      if (inst.status && inst.status !== 'running') return { ...base, machines: null, re: null, pe: null, errors: [] as string[] };
      const [machines, active, clock, pe] = await Promise.all([
        settle(this.machines(inst)), settle(this.active(inst)),
        settle(json(this.http, `${trim(inst.re_url)}/api/engine/clock`)), settle(this.peState(inst)),
      ]);
      const byCategory: Record<string, number> = {};
      for (const m of machines.value ?? []) { const c = categoryOf(m); byCategory[c] = (byCategory[c] ?? 0) + 1; }
      const events = active.value ?? [];
      const v = pe.value ? sparse(pe.value.assembledVector, 0) : null;
      return {
        ...base,
        machines: machines.value ? { count: machines.value.length, byCategory } : null,
        re: {
          clock: clock.value ? pick(clock.value, ['instance', 'lamport', 'commit', 'step']) : null,
          activeEvents: active.value ? events.length : null,
          justMatched: active.value ? events.filter(e => e?.vector?.wasJustMatched).length : null,
        },
        pe: pe.value ? {
          globalStep: pe.value.globalStep ?? null,
          dimension: pe.value.perceptionDimension ?? (Array.isArray(pe.value.assembledVector) ? pe.value.assembledVector.length : null),
          cellsSet: v!.set,
          sources: Array.isArray(pe.value.sources) ? pe.value.sources.length : null,
          lastPush: pe.value.lastPush ?? null,
          auto: pe.value.auto ?? null,
        } : null,
        errors: [machines, active, clock, pe].map(r => r.error).filter((e): e is string => !!e),
      };
    }));
    return { at: new Date().toISOString(), instances: rows };
  }

  async machinesOf(id: string) {
    const inst = this.find(id);
    const [machines, active] = await Promise.all([this.machines(inst), settle(this.active(inst))]);
    const counts = activeByMachine(active.value ?? []);
    return { id, machines: machines.map(m => machineRow(m, counts)), activeError: active.error };
  }

  async perceptionOf(id: string) {
    const inst = this.find(id);
    const [pe, active, isre] = await Promise.all([
      settle(this.peState(inst)), settle(this.active(inst)),
      settle(json(this.http, `${trim(inst.re_url)}/api/engine/isre-history`)),
    ]);
    const events = (active.value ?? []).map(e => ({
      machineId: String(e?.machineId ?? ''), sequenceId: String(e?.sequenceId ?? ''), eventId: String(e?.vector?.id ?? ''),
      isInitial: !!e?.vector?.isInitial, justMatched: !!e?.vector?.wasJustMatched,
    }));
    const history = Array.isArray(isre.value?.history) ? isre.value.history : [];
    return {
      id,
      pe: pe.value ? {
        globalStep: pe.value.globalStep ?? null,
        dimension: pe.value.perceptionDimension ?? (Array.isArray(pe.value.assembledVector) ? pe.value.assembledVector.length : 0),
        matchAlgorithm: pe.value.matchAlgorithm ?? null,
        lastPush: pe.value.lastPush ?? null,
        ...sparse(pe.value.assembledVector),
        sources: (Array.isArray(pe.value.sources) ? pe.value.sources : []).map(sourceRow),
      } : null,
      peError: pe.error,
      re: { activeEvents: events, isreHistory: history.slice(-MAX_HISTORY), isreHistoryTotal: history.length },
      reError: active.error ?? isre.error,
    };
  }
}
