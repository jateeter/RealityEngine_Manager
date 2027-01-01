// Read-only Universe view backend (RealityEngine_Manager#393).
//
// Reads every instance in the instance registry (voters and followers) through
// its own RE and PE routes over lane TLS. Never writes, posts, resets, or
// mutates any engine, and never substitutes another engine for a missing or
// stopped instance.

export interface UniverseHttp {
  /** timeoutMs overrides the client's default read timeout for this call. */
  readonly get: (url: string, opts?: { timeoutMs?: number }) => Promise<{ status: number; data: any }>;
}

export interface UniverseRegistryInstance {
  id: string;
  runtime: string;
  role?: 'voter' | 'follower' | string;
  re_url: string;
  pe_url: string;
  status?: string;
  instance_uuid?: string;
}

export class UniverseError extends Error {
  constructor(public status: number, message: string, public detail?: Record<string, unknown>) {
    super(message);
  }
}

export interface RegionSpan {
  offset: number;
  length: number;
}

export interface UniverseEventRef {
  eventId: string;
  sequenceId?: string;
  step?: number;
}

export interface UniverseMachineEntry {
  id: string;
  name: string;
  category: string;
  domain: string;
  input: RegionSpan | null;
  output: RegionSpan | null;
  activeEvents: UniverseEventRef[];
  justMatchedEvents: UniverseEventRef[];
}

export interface UniverseSourceSummary {
  id: string;
  name: string;
  kind: string;
  active: boolean;
  offset: number;
  length: number;
}

export interface UniverseSparseCell {
  index: number;
  value: number;
}

export interface UniverseIsreHistoryEntry {
  stepNumber: number;
  length: number;
  nonZero: UniverseSparseCell[];
  nonZeroCells: number;
}

export interface UniverseInstanceSummary {
  id: string;
  runtime: string;
  role: 'voter' | 'follower';
  status: string;
  running: boolean;
  instanceUuid: string | null;
  reClock: number | null;
  machineCount: number;
  machinesByCategory: Record<string, number>;
  activeEventCount: number;
  justMatchedCount: number;
  peStep: number | null;
  perceptionDimension: number | null;
  inputCellsSet: number;
  sourcesCount: number;
  sources: UniverseSourceSummary[];
  reError: string | null;
  peError: string | null;
  /** Optional A2 dynamic allocation map when served by the engine; null until A2 ships. */
  allocationMap: unknown | null;
}

export interface UniverseOverviewResponse {
  fetchedAt: string;
  readOnly: true;
  instanceCount: number;
  runningCount: number;
  instances: UniverseInstanceSummary[];
}

export interface UniverseMachinesResponse {
  instanceId: string;
  runtime: string;
  role: 'voter' | 'follower';
  status: string;
  readOnly: true;
  reClock: number | null;
  machineCount: number;
  machinesByCategory: Record<string, number>;
  machines: UniverseMachineEntry[];
  isreHistory: UniverseIsreHistoryEntry[];
  reError: string | null;
}

export interface UniversePerceptionResponse {
  instanceId: string;
  runtime: string;
  role: 'voter' | 'follower';
  status: string;
  readOnly: true;
  step: number | null;
  perceptionDimension: number;
  assembledVector: number[];
  nonZeroCells: number;
  sources: UniverseSourceSummary[];
  peError: string | null;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidInstanceId(id: string): boolean {
  return ID_RE.test(id);
}

function isRunning(inst: UniverseRegistryInstance): boolean {
  return !inst.status || inst.status === 'running';
}

function roleOf(inst: UniverseRegistryInstance): 'voter' | 'follower' {
  return inst.role === 'follower' ? 'follower' : 'voter';
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

async function fetchJson(http: UniverseHttp, url: string, label: string, timeoutMs?: number): Promise<any> {
  let r: { status: number; data: any };
  try {
    r = await http.get(url, timeoutMs === undefined ? undefined : { timeoutMs });
  } catch (e: any) {
    throw new Error(`${label}: ${e?.message ?? e}`);
  }
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`${label}: HTTP ${r.status}`);
  }
  return r.data;
}

function parseRegion(raw: any): RegionSpan | null {
  if (!raw || typeof raw !== 'object') return null;
  const offset = Number(raw.offset ?? raw.start);
  const length = Number(raw.length ?? raw.size);
  if (!Number.isFinite(offset) || !Number.isFinite(length) || length < 0) return null;
  return { offset, length };
}

function extractMachinesArray(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.machines)) return data.machines;
  if (Array.isArray(data?.items)) return data.items;
  return [];
}

function extractClock(data: any): number | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data.lamport ?? data.clock ?? data.value ?? data.re?.lamport;
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

function extractClockStep(data: any): number | null {
  if (!data || typeof data !== 'object') return null;
  return typeof data.step === 'number' && Number.isFinite(data.step) ? data.step : null;
}

function extractPeStep(pe: any): number | null {
  if (!pe || typeof pe !== 'object') return null;
  const candidate = pe.globalStep ?? pe.stepCount ?? pe.step;
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

function extractEventsByMachine(activeData: any): {
  activeByMachine: Map<string, UniverseEventRef[]>;
  matchedByMachine: Map<string, UniverseEventRef[]>;
  activeTotal: number;
  matchedTotal: number;
} {
  const activeByMachine = new Map<string, UniverseEventRef[]>();
  const matchedByMachine = new Map<string, UniverseEventRef[]>();
  let activeTotal = 0;
  let matchedTotal = 0;

  const push = (map: Map<string, UniverseEventRef[]>, machineKey: string, ref: UniverseEventRef) => {
    const list = map.get(machineKey) ?? [];
    list.push(ref);
    map.set(machineKey, list);
  };

  const toEventRef = (item: any): UniverseEventRef => {
    if (typeof item === 'string') return { eventId: item };
    const vec = item?.vector && typeof item.vector === 'object' ? item.vector : null;
    return {
      eventId: String(vec?.id ?? item?.eventId ?? item?.id ?? item?.event ?? 'unknown'),
      ...(item?.sequenceId ? { sequenceId: String(item.sequenceId) } : {}),
      ...(typeof item?.step === 'number' ? { step: item.step } : {}),
    };
  };

  if (activeData && typeof activeData === 'object') {
    // Shape 1: { machines: [{ id, name, activeEvents: [...], justMatchedEvents: [...] }] }
    if (Array.isArray(activeData.machines)) {
      for (const m of activeData.machines) {
        const key = String(m?.name ?? m?.machineName ?? m?.id ?? '');
        if (!key) continue;
        const activeList = Array.isArray(m.activeEvents) ? m.activeEvents : Array.isArray(m.active) ? m.active : [];
        const matchedList = Array.isArray(m.justMatchedEvents)
          ? m.justMatchedEvents
          : Array.isArray(m.justMatched)
            ? m.justMatched
            : Array.isArray(m.matchedEvents)
              ? m.matchedEvents
              : [];
        for (const ev of activeList) {
          push(activeByMachine, key, toEventRef(ev));
          activeTotal += 1;
        }
        for (const ev of matchedList) {
          push(matchedByMachine, key, toEventRef(ev));
          matchedTotal += 1;
        }
      }
    }

    // Shape 2: { activeEvents: [{ machineId|machineName|machine, eventId|id }], justMatchedEvents: [...] }
    const flatActive = Array.isArray(activeData.activeEvents)
      ? activeData.activeEvents
      : Array.isArray(activeData.active)
        ? activeData.active
        : [];
    const flatMatched = Array.isArray(activeData.justMatchedEvents)
      ? activeData.justMatchedEvents
      : Array.isArray(activeData.justMatched)
        ? activeData.justMatched
        : Array.isArray(activeData.matched)
          ? activeData.matched
          : [];
    for (const ev of flatActive) {
      const key = String(ev?.machineId ?? ev?.machineName ?? ev?.machine ?? '');
      const ref = toEventRef(ev);
      if (key) push(activeByMachine, key, ref);
      activeTotal += 1;
      if (ev?.vector?.wasJustMatched === true || ev?.wasJustMatched === true) {
        if (key) push(matchedByMachine, key, ref);
        matchedTotal += 1;
      }
    }
    for (const ev of flatMatched) {
      const key = String(ev?.machineId ?? ev?.machineName ?? ev?.machine ?? '');
      if (key) push(matchedByMachine, key, toEventRef(ev));
      matchedTotal += 1;
    }

    // Shape 3: { activeByMachine: { [machine]: [...] }, justMatchedByMachine: { [machine]: [...] } }
    if (activeData.activeByMachine && typeof activeData.activeByMachine === 'object') {
      for (const [key, list] of Object.entries(activeData.activeByMachine)) {
        if (!Array.isArray(list)) continue;
        for (const ev of list) {
          push(activeByMachine, key, toEventRef(ev));
          activeTotal += 1;
        }
      }
    }
    if (activeData.justMatchedByMachine && typeof activeData.justMatchedByMachine === 'object') {
      for (const [key, list] of Object.entries(activeData.justMatchedByMachine)) {
        if (!Array.isArray(list)) continue;
        for (const ev of list) {
          push(matchedByMachine, key, toEventRef(ev));
          matchedTotal += 1;
        }
      }
    }
  }

  return { activeByMachine, matchedByMachine, activeTotal, matchedTotal };
}

function normalizeMachine(
  raw: any,
  activeByMachine: Map<string, UniverseEventRef[]>,
  matchedByMachine: Map<string, UniverseEventRef[]>,
): UniverseMachineEntry {
  const m = raw?.machine && typeof raw.machine === 'object' ? raw.machine : raw;
  const id = String(m?.id ?? raw?.id ?? m?.name ?? 'unknown');
  const name = String(m?.name ?? raw?.name ?? id);
  const category = String(m?.metadata?.category ?? raw?.category ?? 'general');
  const domain = String(m?.metadata?.domain ?? raw?.domain ?? category);
  const pm = m?.perceptualMapping ?? raw?.perceptualMapping ?? {};
  const input = parseRegion(pm?.input ?? m?.inputRegion ?? raw?.input);
  const output = parseRegion(pm?.output ?? m?.outputRegion ?? raw?.output);

  const inlineActive = Array.isArray(raw?.activeEvents) ? raw.activeEvents : [];
  const inlineMatched = Array.isArray(raw?.justMatchedEvents) ? raw.justMatchedEvents : [];

  const activeEvents = activeByMachine.get(id) ?? activeByMachine.get(name) ?? inlineActive.map((ev: any) =>
    typeof ev === 'string' ? { eventId: ev } : { eventId: String(ev?.vector?.id ?? ev?.eventId ?? ev?.id ?? 'unknown') },
  );
  const justMatchedEvents = matchedByMachine.get(id) ?? matchedByMachine.get(name) ?? inlineMatched.map((ev: any) =>
    typeof ev === 'string' ? { eventId: ev } : { eventId: String(ev?.vector?.id ?? ev?.eventId ?? ev?.id ?? 'unknown') },
  );

  return { id, name, category, domain, input, output, activeEvents, justMatchedEvents };
}

function normalizeSources(rawSources: any): UniverseSourceSummary[] {
  const arr = Array.isArray(rawSources) ? rawSources : Array.isArray(rawSources?.sources) ? rawSources.sources : [];
  return arr.map((s: any) => ({
    id: String(s?.id ?? s?.sourceId ?? 'unknown'),
    name: String(s?.name ?? s?.id ?? 'source'),
    kind: String(s?.kind ?? s?.type ?? 'unknown'),
    active: Boolean(s?.active),
    offset: Number.isFinite(Number(s?.offset ?? s?.region?.offset)) ? Number(s?.offset ?? s?.region?.offset) : 0,
    length: Number.isFinite(Number(s?.length ?? s?.region?.length ?? s?.dimension))
      ? Number(s?.length ?? s?.region?.length ?? s?.dimension)
      : 0,
  }));
}

function normalizeVector(raw: any): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  });
}

function countNonZero(vec: readonly number[]): number {
  let count = 0;
  for (const v of vec) {
    if (Math.abs(v) > 1e-9) count += 1;
  }
  return count;
}

function normalizeSparseCells(raw: any): UniverseSparseCell[] {
  if (!Array.isArray(raw)) return [];
  const out: UniverseSparseCell[] = [];
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    const index = Number(c.index);
    const value = Number(c.value);
    if (Number.isFinite(index) && Number.isFinite(value)) {
      out.push({ index, value });
    }
  }
  return out;
}

function normalizeIsreHistory(raw: any): UniverseIsreHistoryEntry[] {
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.history)
      ? raw.history
      : [];
  return arr.slice(-25).map((entry: any, idx: number) => {
    const stepNumber = typeof entry?.stepNumber === 'number'
      ? entry.stepNumber
      : typeof entry?.step === 'number'
        ? entry.step
        : idx;
    let nonZero: UniverseSparseCell[];
    let length: number;
    if (Array.isArray(entry?.nonZero)) {
      nonZero = normalizeSparseCells(entry.nonZero);
      length = typeof entry?.length === 'number' && Number.isFinite(entry.length) ? entry.length : 0;
    } else {
      const vec = normalizeVector(entry?.isre ?? entry?.vector ?? entry?.inputEvent);
      nonZero = [];
      for (let i = 0; i < vec.length; i += 1) {
        if (Math.abs(vec[i]) > 1e-9) nonZero.push({ index: i, value: vec[i] });
      }
      length = typeof entry?.length === 'number' && Number.isFinite(entry.length) ? entry.length : vec.length;
    }
    return {
      stepNumber,
      length,
      nonZero,
      nonZeroCells: nonZero.length,
    };
  });
}

function countCategories(machines: readonly UniverseMachineEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of machines) {
    out[m.category] = (out[m.category] ?? 0) + 1;
  }
  return out;
}

/**
 * How long one engine's GET /api/machines is reused. The response is the whole
 * loaded corpus (24 MB per engine at 1605 machines), and the overview, every
 * compared card and every expanded tree read it. Fetched once per caller, a
 * single Universe view refresh pulled 5 x 24 MB several times over and parsed
 * it all on the backend's one thread, so the small reads queued behind it
 * (RE clock: 10 ms direct, >10 s through Manager) and timed out. Concurrent
 * callers now share one in-flight fetch, and its result is reused for this
 * long. A machine-set change drops it (invalidateMachines), as it drops
 * Manager's other machine caches.
 *
 * Nothing outlives its TTL: a settled corpus is released when the TTL runs
 * out, by a timer and by a sweep on every read. Engines restarting on free
 * ports therefore never accumulate retired endpoints' corpora (Codex review
 * of #502: eight replacements retained eight 24 MB corpora).
 */
export const UNIVERSE_MACHINES_TTL_MS = 5_000;

/**
 * The corpus read's own timeout. The small reads (clock, active events, PE
 * state) keep the client's 10 s; 24 MB per engine did not always arrive in
 * 10 s on the 16 GB MacBook under load, while the frontend already gives the
 * same reads 30 s (universeApi.ts).
 */
export const UNIVERSE_MACHINES_TIMEOUT_MS = 30_000;

interface MachinesEntry {
  at: number | null; // null while in flight
  promise: Promise<any>;
}

/** Schedules the release of a settled corpus; the returned handle does not hold the process open. */
export type UniverseTimer = (fn: () => void, ms: number) => void;
const unrefTimer: UniverseTimer = (fn, ms) => {
  setTimeout(fn, ms).unref?.();
};

export class UniversePanel {
  private readonly machinesCache = new Map<string, MachinesEntry>();

  constructor(
    private readonly http: UniverseHttp,
    private readonly instances: () => readonly UniverseRegistryInstance[],
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly machinesTtlMs: number = UNIVERSE_MACHINES_TTL_MS,
    private readonly clock: () => number = () => Date.now(),
    private readonly setTimer: UniverseTimer = unrefTimer,
  ) {}

  /** Cached corpora, in flight or settled (for tests). */
  get machinesCacheSize(): number {
    return this.machinesCache.size;
  }

  private expired(entry: MachinesEntry): boolean {
    return entry.at !== null && this.clock() - entry.at >= this.machinesTtlMs;
  }

  /** Release every settled corpus past its TTL; in-flight reads stay shared. */
  private sweepMachines(): void {
    for (const [url, entry] of this.machinesCache) {
      if (this.expired(entry)) this.machinesCache.delete(url);
    }
  }

  /** The machine set changed: the next read refetches every engine's corpus. */
  invalidateMachines(): void {
    this.machinesCache.clear();
  }

  /** One engine's GET /api/machines, shared by concurrent callers and reused for machinesTtlMs. */
  private fetchMachines(reBase: string): Promise<any> {
    const url = `${reBase}/api/machines`;
    this.sweepMachines();
    const hit = this.machinesCache.get(url);
    if (hit) return hit.promise;
    const entry: MachinesEntry = { at: null, promise: Promise.resolve(null) };
    entry.promise = fetchJson(this.http, url, 'RE machines', UNIVERSE_MACHINES_TIMEOUT_MS).then(
      (data) => {
        if (this.machinesCache.get(url) === entry) {
          entry.at = this.clock();
          this.setTimer(() => {
            if (this.machinesCache.get(url) === entry) this.machinesCache.delete(url);
          }, this.machinesTtlMs);
        }
        return data;
      },
      (err) => {
        // A failure is not reused: the next caller tries again.
        if (this.machinesCache.get(url) === entry) this.machinesCache.delete(url);
        throw err;
      },
    );
    this.machinesCache.set(url, entry);
    return entry.promise;
  }

  private requireRunningInstance(id: string): UniverseRegistryInstance {
    if (!isValidInstanceId(id)) {
      throw new UniverseError(400, 'Invalid instance id');
    }
    const all = this.instances();
    const inst = all.find((i) => i.id === id);
    if (!inst) {
      throw new UniverseError(404, `Engine instance '${id}' is not registered`, {
        available: all.map((i) => i.id),
      });
    }
    if (!isRunning(inst)) {
      throw new UniverseError(503, `Engine instance '${id}' is not running (${inst.status})`, {
        instanceId: id,
        status: inst.status,
      });
    }
    return inst;
  }

  /** GET /api/universe — read-only overview of every registered instance. */
  async overview(): Promise<UniverseOverviewResponse> {
    const all = [...this.instances()];
    const summaries = await Promise.all(all.map((inst) => this.summarizeInstance(inst)));
    return {
      fetchedAt: this.now(),
      readOnly: true,
      instanceCount: summaries.length,
      runningCount: summaries.filter((s) => s.running).length,
      instances: summaries,
    };
  }

  private async summarizeInstance(inst: UniverseRegistryInstance): Promise<UniverseInstanceSummary> {
    const running = isRunning(inst);
    const base: UniverseInstanceSummary = {
      id: inst.id,
      runtime: inst.runtime,
      role: roleOf(inst),
      status: inst.status ?? 'running',
      running,
      instanceUuid: inst.instance_uuid ?? null,
      reClock: null,
      machineCount: 0,
      machinesByCategory: {},
      activeEventCount: 0,
      justMatchedCount: 0,
      peStep: null,
      perceptionDimension: null,
      inputCellsSet: 0,
      sourcesCount: 0,
      sources: [],
      reError: null,
      peError: null,
      allocationMap: null,
    };
    if (!running) return base;

    const reBase = stripSlash(inst.re_url);
    const peBase = stripSlash(inst.pe_url);

    const [clockRes, machinesRes, activeRes, peStateRes] = await Promise.allSettled([
      fetchJson(this.http, `${reBase}/api/engine/clock`, 'RE clock'),
      this.fetchMachines(reBase),
      fetchJson(this.http, `${reBase}/api/engine/active`, 'RE active'),
      fetchJson(this.http, `${peBase}/api/state`, 'PE state'),
    ]);

    const reErrors: string[] = [];
    if (clockRes.status === 'fulfilled') {
      base.reClock = extractClock(clockRes.value);
      if (!base.instanceUuid) {
        const uuid = clockRes.value?.instance ?? clockRes.value?.instanceUuid;
        if (typeof uuid === 'string' && uuid) base.instanceUuid = uuid;
      }
    } else {
      reErrors.push(String(clockRes.reason?.message ?? clockRes.reason));
    }

    const activeStats = activeRes.status === 'fulfilled'
      ? extractEventsByMachine(activeRes.value)
      : { activeByMachine: new Map(), matchedByMachine: new Map(), activeTotal: 0, matchedTotal: 0 };
    if (activeRes.status === 'rejected') {
      reErrors.push(String(activeRes.reason?.message ?? activeRes.reason));
    }
    base.activeEventCount = activeStats.activeTotal;
    base.justMatchedCount = activeStats.matchedTotal;

    if (machinesRes.status === 'fulfilled') {
      const normalized = extractMachinesArray(machinesRes.value).map((m) =>
        normalizeMachine(m, activeStats.activeByMachine, activeStats.matchedByMachine),
      );
      base.machineCount = normalized.length;
      base.machinesByCategory = countCategories(normalized);
    } else {
      reErrors.push(String(machinesRes.reason?.message ?? machinesRes.reason));
    }
    if (reErrors.length) base.reError = reErrors.join('; ');

    if (peStateRes.status === 'fulfilled') {
      const pe = peStateRes.value ?? {};
      const vec = normalizeVector(pe.assembledVector ?? pe.inputEvent ?? pe.vector);
      const sources = normalizeSources(pe.sources);
      base.peStep = extractPeStep(pe);
      base.perceptionDimension = typeof pe.perceptionDimension === 'number' ? pe.perceptionDimension : vec.length;
      base.inputCellsSet = countNonZero(vec);
      base.sourcesCount = sources.length;
      base.sources = sources;
    } else {
      base.peError = String(peStateRes.reason?.message ?? peStateRes.reason);
    }

    return base;
  }

  /** GET /api/universe/:id/machines — read-only machine corpus, active/matched events, and ISRE history. */
  async machines(id: string): Promise<UniverseMachinesResponse> {
    const inst = this.requireRunningInstance(id);
    const reBase = stripSlash(inst.re_url);

    const [clockRes, machinesRes, activeRes] = await Promise.allSettled([
      fetchJson(this.http, `${reBase}/api/engine/clock`, 'RE clock'),
      this.fetchMachines(reBase),
      fetchJson(this.http, `${reBase}/api/engine/active`, 'RE active'),
    ]);

    const errors: string[] = [];
    const reClock = clockRes.status === 'fulfilled' ? extractClock(clockRes.value) : null;
    const reStep = clockRes.status === 'fulfilled' ? extractClockStep(clockRes.value) : null;
    if (clockRes.status === 'rejected') errors.push(String(clockRes.reason?.message ?? clockRes.reason));

    // SURFACE_SPEC GET /api/engine/isre-history: returns ascending stepNumber
    // from `from` with at most `limit` entries. Compute `from` from the clock's
    // latest committed step so we fetch the latest 25 steps (not the oldest 25);
    // when step is unknown or < 0, fetch without `limit` and take the tail.
    const historyUrl = reStep !== null && reStep >= 0
      ? `${reBase}/api/engine/isre-history?from=${Math.max(0, reStep - 24)}&limit=25`
      : `${reBase}/api/engine/isre-history`;
    let isreHistory: UniverseIsreHistoryEntry[] = [];
    try {
      const historyData = await fetchJson(this.http, historyUrl, 'RE ISRE history');
      isreHistory = normalizeIsreHistory(historyData);
    } catch (e: any) {
      errors.push(String(e?.message ?? e));
    }

    const activeStats = activeRes.status === 'fulfilled'
      ? extractEventsByMachine(activeRes.value)
      : { activeByMachine: new Map(), matchedByMachine: new Map(), activeTotal: 0, matchedTotal: 0 };
    if (activeRes.status === 'rejected') errors.push(String(activeRes.reason?.message ?? activeRes.reason));

    let normalized: UniverseMachineEntry[] = [];
    if (machinesRes.status === 'fulfilled') {
      normalized = extractMachinesArray(machinesRes.value)
        .map((m) => normalizeMachine(m, activeStats.activeByMachine, activeStats.matchedByMachine))
        .sort((a, b) => a.name.localeCompare(b.name));
    } else {
      errors.push(String(machinesRes.reason?.message ?? machinesRes.reason));
    }

    return {
      instanceId: inst.id,
      runtime: inst.runtime,
      role: roleOf(inst),
      status: inst.status ?? 'running',
      readOnly: true,
      reClock,
      machineCount: normalized.length,
      machinesByCategory: countCategories(normalized),
      machines: normalized,
      isreHistory,
      reError: errors.length ? errors.join('; ') : null,
    };
  }

  /** GET /api/universe/:id/perception — read-only PE assembled input space and source regions. */
  async perception(id: string): Promise<UniversePerceptionResponse> {
    const inst = this.requireRunningInstance(id);
    const peBase = stripSlash(inst.pe_url);

    let pe: any = null;
    let peError: string | null = null;
    try {
      pe = await fetchJson(this.http, `${peBase}/api/state`, 'PE state');
    } catch (e: any) {
      peError = String(e?.message ?? e);
    }

    let sources = normalizeSources(pe?.sources);
    if (!sources.length && !peError) {
      try {
        const sr = await this.http.get(`${peBase}/api/sources`);
        if (sr.status >= 200 && sr.status < 300) sources = normalizeSources(sr.data);
      } catch {
        // optional fallback when /api/state omitted sources
      }
    }

    const assembledVector = normalizeVector(pe?.assembledVector ?? pe?.inputEvent ?? pe?.vector);
    const perceptionDimension = typeof pe?.perceptionDimension === 'number'
      ? pe.perceptionDimension
      : assembledVector.length;
    const step = extractPeStep(pe);

    return {
      instanceId: inst.id,
      runtime: inst.runtime,
      role: roleOf(inst),
      status: inst.status ?? 'running',
      readOnly: true,
      step,
      perceptionDimension,
      assembledVector,
      nonZeroCells: countNonZero(assembledVector),
      sources,
      peError,
    };
  }
}
