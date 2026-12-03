/**
 * The machine selection that drives every visualization (#390): one place,
 * kept per engine instance, empty meaning every machine.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  filterGraph, filterMachines, loadSelections, saveSelections, selectedIds, withPresence,
  MACHINE_SELECTION_STORAGE_KEY,
} from '../machineSelection';
import { useVisualizerStore, currentMachineSelection } from '../store';

const machines = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];

describe('machineSelection', () => {
  it('an empty selection is every machine', () => {
    expect(selectedIds({}, 'cpp-1')).toBeNull();
    expect(selectedIds({ 'cpp-1': [] }, 'cpp-1')).toBeNull();
    expect(filterMachines(machines, null)).toBe(machines);
  });

  it('narrows machines and a graph, keeping only edges inside the selection', () => {
    const sel = selectedIds({ 'cpp-1': [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }, 'cpp-1');
    expect(filterMachines(machines, sel).map(m => m.id)).toEqual(['a', 'b']);
    const graph = {
      nodes: machines, perceptualSpaceDimension: 8,
      edges: [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }],
    };
    const narrowed = filterGraph(graph, sel);
    expect(narrowed.nodes.map(n => n.id)).toEqual(['a', 'b']);
    expect(narrowed.edges).toEqual([{ source: 'a', target: 'b' }]);
    expect(narrowed.perceptualSpaceDimension).toBe(8);
  });

  it('marks a selected machine the engine does not hold, and keeps it', () => {
    const marked = withPresence([{ id: 'a', name: 'A' }, { id: 'z', name: 'Z' }], machines);
    expect(marked).toEqual([{ id: 'a', name: 'A', present: true }, { id: 'z', name: 'Z', present: false }]);
  });

  it('round-trips through storage and ignores garbage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    saveSelections({ 'go-1': [{ id: 'x', name: 'X' }] }, storage);
    expect(loadSelections(storage)).toEqual({ 'go-1': [{ id: 'x', name: 'X' }] });
    store.set(MACHINE_SELECTION_STORAGE_KEY, '{"cpp-1": "nope", "lsp-1": [{"id": 1}, {"id": "k"}]}');
    expect(loadSelections(storage)).toEqual({ 'lsp-1': [{ id: 'k', name: 'k' }] });
    store.set(MACHINE_SELECTION_STORAGE_KEY, 'not json');
    expect(loadSelections(storage)).toEqual({});
  });
});

describe('the store keeps one selection per engine instance', () => {
  beforeEach(() => {
    useVisualizerStore.setState({ activeEngineId: null, machineSelections: {}, machinesVersion: 0 });
  });

  it('switching engines and back restores the selection', () => {
    const s = useVisualizerStore.getState();
    s.setActiveEngineId('cpp-1');
    useVisualizerStore.getState().setMachineSelection([{ id: 'a', name: 'A' }]);
    expect([...currentMachineSelection()!]).toEqual(['a']);
    useVisualizerStore.getState().setActiveEngineId('go-1');
    expect(currentMachineSelection()).toBeNull();
    useVisualizerStore.getState().setActiveEngineId('cpp-1');
    expect([...currentMachineSelection()!]).toEqual(['a']);
  });

  it('a selection change bumps machinesVersion, so every view refetches', () => {
    useVisualizerStore.getState().setActiveEngineId('cpp-1');
    const before = useVisualizerStore.getState().machinesVersion;
    useVisualizerStore.getState().setMachineSelection([{ id: 'b', name: 'B' }]);
    expect(useVisualizerStore.getState().machinesVersion).toBe(before + 1);
  });
});
