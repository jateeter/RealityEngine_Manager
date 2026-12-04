// The Universe view's client: the Visualizer backend's /api/universe routes.
// The backend reaches each engine; this never does.
import axios from 'axios';

const http = axios.create({ timeout: 60_000, validateStatus: () => true });

export interface Region { offset: number; length: number }
export interface InstanceSummary {
  id: string; runtime: string; role: 'voter' | 'follower'; status: string | null;
  machines: { count: number; byCategory: Record<string, number> } | null;
  re: { clock: { instance?: string; lamport?: number; commit?: number; step?: number } | null; activeEvents: number | null; justMatched: number | null } | null;
  pe: { globalStep: number | null; dimension: number | null; cellsSet: number; sources: number | null; lastPush: unknown; auto: { running?: boolean; intervalMs?: number } | null } | null;
  errors: string[];
}
export interface Summary { at: string; instances: InstanceSummary[] }
export interface MachineRow {
  id: string; name: string; category: string; input: Region | null; output: Region | null;
  sequences: number; events: number; activeEvents: number; justMatched: number;
}
export interface Machines { id: string; machines: MachineRow[]; activeError: string | null }
export interface SourceRow { id: string; name: string; type: string; active: boolean; machineId: string | null; region: Region | null }
export interface ActiveEvent { machineId: string; sequenceId: string; eventId: string; isInitial: boolean; justMatched: boolean }
export interface Perception {
  id: string;
  pe: { globalStep: number | null; dimension: number; matchAlgorithm: string | null; lastPush: unknown;
    set: number; cells: [number, number][]; truncated: boolean; sources: SourceRow[] } | null;
  peError: string | null;
  re: { activeEvents: ActiveEvent[]; isreHistory: unknown[]; isreHistoryTotal: number };
  reError: string | null;
}

async function get<T>(path: string): Promise<T> {
  const r = await http.get(path);
  if (r.status !== 200) throw new Error(r.data?.error ?? `${path} answered ${r.status}`);
  return r.data as T;
}

export const universeApi = {
  summary: () => get<Summary>('/api/universe'),
  machines: (id: string) => get<Machines>(`/api/universe/${encodeURIComponent(id)}/machines`),
  perception: (id: string) => get<Perception>(`/api/universe/${encodeURIComponent(id)}/perception`),
};

/** Rows of the corpus table: one per machine name, with each instance's copy. */
export interface CorpusRow { key: string; name: string; category: string; input: Region | null; output: Region | null;
  per: Record<string, MachineRow | undefined>; differs: boolean }

const regionKey = (r: Region | null) => (r ? `${r.offset}+${r.length}` : '');

/**
 * Machines are matched across instances by name: an instance can give the same
 * corpus machine its own id. A row differs when some instance lacks it or holds
 * it at another region.
 */
export function corpusRows(byInstance: Record<string, MachineRow[]>): CorpusRow[] {
  const ids = Object.keys(byInstance);
  const rows = new Map<string, CorpusRow>();
  for (const id of ids) {
    for (const m of byInstance[id]) {
      const key = m.name || m.id;
      const row = rows.get(key) ?? { key, name: key, category: m.category, input: m.input, output: m.output, per: {}, differs: false };
      row.per[id] = m;
      rows.set(key, row);
    }
  }
  for (const row of rows.values()) {
    const copies = ids.map(id => row.per[id]);
    row.differs = copies.some(c => !c)
      || new Set(copies.map(c => `${regionKey(c!.input)}|${regionKey(c!.output)}`)).size > 1;
  }
  return [...rows.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

/** Cells whose values are not the same on every instance given (absent counts as 0). */
export function differingCells(perInstance: Record<string, [number, number][]>): Set<number> {
  const ids = Object.keys(perInstance);
  const out = new Set<number>();
  if (ids.length < 2) return out;
  const maps = ids.map(id => new Map(perInstance[id]));
  const all = new Set<number>(maps.flatMap(m => [...m.keys()]));
  for (const i of all) {
    const v0 = maps[0].get(i) ?? 0;
    if (maps.some(m => (m.get(i) ?? 0) !== v0)) out.add(i);
  }
  return out;
}
