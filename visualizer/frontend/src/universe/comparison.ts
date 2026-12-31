// Pure comparison & domain-grouping helpers for the Universe view (Manager#393).
// Differences across engines are marked neutrally, never judged: deployments
// may legitimately carry different corpora or regions.

import type {
  RegionSpan,
  UniverseMachineEntry,
  UniversePerceptionResponse,
} from './universeApi';

export interface CorpusComparisonCell {
  present: boolean;
  entry: UniverseMachineEntry | null;
  regionDiffers: boolean;
}

export interface CorpusComparisonRow {
  name: string;
  missingOnAny: boolean;
  regionDiffers: boolean;
  byEngine: Record<string, CorpusComparisonCell>;
}

export interface DomainTreeGroup {
  domain: string;
  machines: UniverseMachineEntry[];
}

export function formatRegion(r: RegionSpan | null): string {
  if (!r) return '—';
  return `[${r.offset}..${r.offset + r.length}) (${r.length})`;
}

function regionKey(m: UniverseMachineEntry): string {
  const inKey = m.input ? `${m.input.offset}:${m.input.length}` : 'none';
  const outKey = m.output ? `${m.output.offset}:${m.output.length}` : 'none';
  return `${inKey}|${outKey}`;
}

/**
 * Match loaded machines by name across compared engines.
 * Marks machines absent on any compared engine (`missingOnAny`) or held at
 * different input/output regions (`regionDiffers`).
 */
export function buildCorpusComparison(
  engineIds: readonly string[],
  machinesByEngine: Record<string, readonly UniverseMachineEntry[]>,
): CorpusComparisonRow[] {
  const nameSet = new Set<string>();
  const lookup: Record<string, Map<string, UniverseMachineEntry>> = {};

  for (const id of engineIds) {
    const map = new Map<string, UniverseMachineEntry>();
    for (const m of machinesByEngine[id] ?? []) {
      map.set(m.name, m);
      nameSet.add(m.name);
    }
    lookup[id] = map;
  }

  const names = [...nameSet].sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const presentKeys = new Set<string>();
    let presentCount = 0;
    for (const id of engineIds) {
      const m = lookup[id]?.get(name);
      if (m) {
        presentCount += 1;
        presentKeys.add(regionKey(m));
      }
    }
    const missingOnAny = engineIds.length > 1 && presentCount < engineIds.length;
    const regionDiffers = presentKeys.size > 1;
    const byEngine: Record<string, CorpusComparisonCell> = {};
    for (const id of engineIds) {
      const entry = lookup[id]?.get(name) ?? null;
      byEngine[id] = {
        present: entry !== null,
        entry,
        regionDiffers: entry !== null && regionDiffers,
      };
    }
    return { name, missingOnAny, regionDiffers, byEngine };
  });
}

/**
 * Identify every input-space cell index where compared PEs hold different
 * assembled values (|a - b| > 1e-6).
 */
export function findInputSpaceDiffCells(
  perceptions: readonly UniversePerceptionResponse[],
): { dimension: number; diffCells: number[]; diffSet: Set<number> } {
  const dimension = perceptions.reduce(
    (max, p) => Math.max(max, p.perceptionDimension || 0, p.assembledVector.length),
    0,
  );
  const diffCells: number[] = [];
  if (perceptions.length < 2 || dimension === 0) {
    return { dimension, diffCells, diffSet: new Set() };
  }
  for (let i = 0; i < dimension; i += 1) {
    const ref = perceptions[0].assembledVector[i] ?? 0;
    for (let k = 1; k < perceptions.length; k += 1) {
      const val = perceptions[k].assembledVector[i] ?? 0;
      if (Math.abs(val - ref) > 1e-6) {
        diffCells.push(i);
        break;
      }
    }
  }
  return { dimension, diffCells, diffSet: new Set(diffCells) };
}

/** Group one engine's loaded machines by domain/category for its card domain tree navigator. */
export function groupMachinesByDomain(
  machines: readonly UniverseMachineEntry[],
): DomainTreeGroup[] {
  const map = new Map<string, UniverseMachineEntry[]>();
  for (const m of machines) {
    const key = (m.domain || m.category || 'general').trim() || 'general';
    const list = map.get(key) ?? [];
    list.push(m);
    map.set(key, list);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, list]) => ({
      domain,
      machines: [...list].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}
