/**
 * The machines the visualizations view (RealityEngine_Manager#390).
 *
 * Visualizer Settings holds one selection of machines per engine instance, and
 * it drives every view that renders machines: the machine and interconnection
 * graphs (2D and 3D), the CES graphs, the Tobias view, and the Reality Engine
 * panel's machine list and step views. The selection lives in one place, the
 * store (`machineSelections`, keyed by instance id), and every view narrows its
 * data through the helpers here, so no two views can disagree.
 *
 * An empty selection means every machine, which is the behaviour before #390.
 * A selected machine the active engine does not hold stays in the selection,
 * shown as absent in Visualizer Settings; it is never dropped silently, and it
 * comes back into view when the engine holds it again.
 */

/** One selected machine: its id on that engine, and its name for display. */
export interface SelectedMachine {
  id: string;
  name: string;
}

/** Selections per engine instance id. */
export type MachineSelections = Record<string, SelectedMachine[]>;

/** The key the selection is kept under before an engine is known. */
export const NO_ENGINE = '';

export const MACHINE_SELECTION_STORAGE_KEY = 're:machine-selection';

/** The selected ids for an engine, or null when every machine is in view. */
export function selectedIds(selections: MachineSelections, engineId: string | null): Set<string> | null {
  const list = selections[engineId ?? NO_ENGINE] ?? [];
  return list.length ? new Set(list.map(m => m.id)) : null;
}

/** The machines in view: all of them when nothing is selected. */
export function filterMachines<T extends { id: string }>(machines: T[], selected: Set<string> | null): T[] {
  return selected ? machines.filter(m => selected.has(m.id)) : machines;
}

/**
 * A machine graph narrowed to the selection: its nodes, and only the edges
 * whose both ends are in view.
 */
export function filterGraph<G extends { nodes: Array<{ id: string }>; edges?: Array<{ source: string; target: string }> }>(
  graph: G,
  selected: Set<string> | null,
): G {
  if (!selected) return graph;
  const nodes = graph.nodes.filter(n => selected.has(n.id));
  const edges = graph.edges?.filter(e => selected.has(e.source) && selected.has(e.target));
  return { ...graph, nodes, ...(edges ? { edges } : {}) };
}

/** Each selected machine, and whether the engine's current machines hold it. */
export function withPresence(selection: SelectedMachine[], machines: Array<{ id: string }>): Array<SelectedMachine & { present: boolean }> {
  const held = new Set(machines.map(m => m.id));
  return selection.map(m => ({ ...m, present: held.has(m.id) }));
}

export function loadSelections(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): MachineSelections {
  try {
    const raw = storage?.getItem(MACHINE_SELECTION_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: MachineSelections = {};
    for (const [engine, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      out[engine] = list
        .filter((m): m is SelectedMachine => !!m && typeof (m as SelectedMachine).id === 'string')
        .map(m => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }));
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSelections(selections: MachineSelections, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(MACHINE_SELECTION_STORAGE_KEY, JSON.stringify(selections));
  } catch {
    // Private mode or a full quota: the selection still holds for this session.
  }
}

/** One key per instance avoids read/modify/write races between browser windows. */
export function loadEngineSelection(id: string | null): SelectedMachine[] {
  try {
    const raw = globalThis.localStorage?.getItem(`${MACHINE_SELECTION_STORAGE_KEY}:${encodeURIComponent(id ?? NO_ENGINE)}`);
    if (!raw) return loadSelections()[id ?? NO_ENGINE] ?? [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => x && typeof x.id === 'string').map(x => ({ id: x.id, name: typeof x.name === 'string' ? x.name : x.id })) : [];
  } catch { return []; }
}
export function saveEngineSelection(id: string | null, machines: SelectedMachine[]): void {
  try { globalThis.localStorage?.setItem(`${MACHINE_SELECTION_STORAGE_KEY}:${encodeURIComponent(id ?? NO_ENGINE)}`, JSON.stringify(machines)); } catch { /* quota */ }
}
