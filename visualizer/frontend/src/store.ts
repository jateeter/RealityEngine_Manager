import { readWindowInstance, writeWindowInstance, boundSocketUrl } from './windowBinding';
import { create } from 'zustand';
import { Machine } from './types';
import { api } from './api';
import type { DomainId } from './components/machineDomains';
import { DOMAIN_ORDER } from './components/machineDomains';
import type { FilterNodeType } from './components/graphFilters';
import { ALL_FILTER_NODE_TYPES } from './components/graphFilters';
import type { ThemeId } from './styles/themes/index';
import type { MachineSelections, SelectedMachine } from './machineSelection';
import { loadSelections, loadEngineSelection, saveEngineSelection, selectedIds, NO_ENGINE } from './machineSelection';

// ── Visualizer settings ───────────────────────────────────────────────────────

export interface VisualizerSettings {
  themeId:             ThemeId;
  compactThreshold:    number;
  edgeOpacity:         number;
  semanticLaneOpacity: number;
  domainHullOpacity:   number;
  animationSpeed:      'slow' | 'normal' | 'fast';
  reduceMotion:        boolean;
  autoOpenLegend:      boolean;
  showCorpusChip:      boolean;
  showEdgeLabels:      boolean;
  threeDDefault:       boolean;
  nodeLabelCutoff:     number;
}

const DEFAULT_SETTINGS: VisualizerSettings = {
  themeId:             'dark',
  compactThreshold:    100,
  edgeOpacity:         0.80,
  semanticLaneOpacity: 0.14,
  domainHullOpacity:   0.75,
  animationSpeed:      'normal',
  reduceMotion:        false,
  autoOpenLegend:      false,
  showCorpusChip:      true,
  showEdgeLabels:      false,
  threeDDefault:       false,
  nodeLabelCutoff:     22,
};

// ── Graph filter state ────────────────────────────────────────────────────────

export interface GraphFilterState {
  enabledNodeTypes: Set<FilterNodeType>;
  portalFocusActive: boolean;
  mqttFocusActive: boolean;
  selectedSemanticLanes: Set<string>;
  mqttMachineIds: Set<string>;
}

const DEFAULT_GRAPH_FILTERS: GraphFilterState = {
  enabledNodeTypes:      new Set(ALL_FILTER_NODE_TYPES),
  portalFocusActive:     false,
  mqttFocusActive:       false,
  selectedSemanticLanes: new Set(),
  mqttMachineIds:        new Set(),
};

interface VisualizerState {
  // Top-level views, switched by ViewNav (#306, #372, #393).
  currentView: 'selection' | 'perceptual-engine' | 'klines' | 'universe';

  settings: VisualizerSettings;
  updateSettings: (patch: Partial<VisualizerSettings>) => void;

  machines: Machine[];
  // Bumped whenever the engine's machine set changes under the app (a load,
  // import or create). Views drawn from the engine's machines refetch on it
  // (#307).
  machinesVersion: number;
  currentMachineId: string | null;
  currentMachine: Machine | null;

  ws: WebSocket | null;

  hoveredDomainId: DomainId | null;
  graphZoomState: { k: number; x: number; y: number } | null;
  selectedDomains: DomainId[];

  graphFilters: GraphFilterState;

  // The active engine instance (EngineSwitcher), and the machines the
  // visualizations view per instance (Visualizer Settings, #390). Empty means
  // every machine. See machineSelection.ts.
  activeEngineId: string | null;
  machineSelections: MachineSelections;
  setActiveEngineId: (id: string | null) => void;
  setMachineSelection: (machines: SelectedMachine[]) => void;

  setCurrentView: (view: 'selection' | 'perceptual-engine' | 'klines' | 'universe') => void;
  setMachines: (machines: Machine[]) => void;
  notifyMachinesChanged: () => void;
  loadMachine: (machineId: string) => Promise<void>;

  connectWebSocket: () => void;
  disconnectWebSocket: () => void;

  setHoveredDomainId: (id: DomainId | null) => void;
  setGraphZoomState: (state: { k: number; x: number; y: number } | null) => void;
  toggleDomain: (id: DomainId) => void;
  setAllDomains: (selected: boolean) => void;

  toggleNodeType: (type: FilterNodeType) => void;
  setPortalFocus: (active: boolean) => void;
  setMqttFocus: (active: boolean) => void;
  toggleSemanticLane: (key: string) => void;
  setMqttMachineIds: (ids: Set<string>) => void;
  resetGraphFilters: () => void;
}

export const useVisualizerStore = create<VisualizerState>((set, get) => ({
  currentView: 'selection',
  machines: [],
  machinesVersion: 0,
  currentMachineId: null,
  currentMachine: null,
  ws: null,
  hoveredDomainId: null,
  graphZoomState: null,
  selectedDomains: [...DOMAIN_ORDER],
  graphFilters: { ...DEFAULT_GRAPH_FILTERS },
  settings: { ...DEFAULT_SETTINGS },
  activeEngineId: readWindowInstance(),
  machineSelections: { ...loadSelections(), ...(readWindowInstance() ? { [readWindowInstance()!]: loadEngineSelection(readWindowInstance()) } : {}) },

  setActiveEngineId: (id) => {
    writeWindowInstance(id);
    if (get().activeEngineId === id) return;
    set(state => ({ activeEngineId: id, machines: [], currentMachine: null, currentMachineId: null,
      graphZoomState: null, machinesVersion: state.machinesVersion + 1,
      machineSelections: { ...state.machineSelections, [id ?? NO_ENGINE]: loadEngineSelection(id) } }));
    window.dispatchEvent(new CustomEvent('re:engine-switched', { detail: { id } }));
  },
  // A change narrows every view: they refetch on machinesVersion (#307).
  setMachineSelection: (machines) => set(state => {
    const key = state.activeEngineId ?? NO_ENGINE;
    const machineSelections = { ...state.machineSelections, [key]: machines };
    saveEngineSelection(state.activeEngineId, machines);
    return { machineSelections, machinesVersion: state.machinesVersion + 1 };
  }),

  updateSettings: (patch) => set(state => ({
    settings: { ...state.settings, ...patch },
  })),

  setCurrentView: (view) => set({ currentView: view }),
  setMachines: (machines) => set({ machines }),
  notifyMachinesChanged: () => set(state => ({ machinesVersion: state.machinesVersion + 1 })),

  loadMachine: async (machineId: string) => {
    try {
      const machine = await api.getMachine(machineId);
      set({ currentMachine: machine, currentMachineId: machineId });
    } catch (error) {
      console.error('Error loading machine:', error);
    }
  },

  connectWebSocket: () => {
    get().ws?.close();
    const ws = new WebSocket(boundSocketUrl());

    ws.onerror = (error) => { console.error('WebSocket error:', error); };
    ws.onmessage = (event) => {
      try { if (['engines-changed', 'engine-unavailable'].includes(JSON.parse(event.data).type)) window.dispatchEvent(new Event('re:engines-changed')); } catch { /* non-JSON frame */ }
    };

    (window as any).realityEngineWS = ws;
    set({ ws });
  },

  disconnectWebSocket: () => {
    const { ws } = get();
    if (ws) {
      ws.close();
      (window as any).realityEngineWS = null;
      set({ ws: null });
    }
  },

  setHoveredDomainId: (id) => set({ hoveredDomainId: id }),
  setGraphZoomState: (state) => set({ graphZoomState: state }),

  toggleDomain: (id) => set(state => {
    const cur = state.selectedDomains;
    return {
      selectedDomains: cur.includes(id) ? cur.filter(d => d !== id) : [...cur, id],
    };
  }),
  setAllDomains: (selected) => set({ selectedDomains: selected ? [...DOMAIN_ORDER] : [] }),

  toggleNodeType: (type) => set(state => {
    const cur = new Set(state.graphFilters.enabledNodeTypes);
    if (cur.has(type)) cur.delete(type); else cur.add(type);
    return { graphFilters: { ...state.graphFilters, enabledNodeTypes: cur } };
  }),

  setPortalFocus: (active) => set(state => ({
    graphFilters: { ...state.graphFilters, portalFocusActive: active },
  })),

  setMqttFocus: (active) => set(state => ({
    graphFilters: { ...state.graphFilters, mqttFocusActive: active },
  })),

  toggleSemanticLane: (key) => set(state => {
    const cur = new Set(state.graphFilters.selectedSemanticLanes);
    if (cur.has(key)) cur.delete(key); else cur.add(key);
    return { graphFilters: { ...state.graphFilters, selectedSemanticLanes: cur } };
  }),

  setMqttMachineIds: (ids) => set(state => ({
    graphFilters: { ...state.graphFilters, mqttMachineIds: ids },
  })),

  resetGraphFilters: () => set({ graphFilters: { ...DEFAULT_GRAPH_FILTERS } }),
}));

/**
 * The machine ids the visualizations view for the active engine, or null for
 * every machine (#390). Read at fetch time by each view, which refetches on
 * machinesVersion; setMachineSelection bumps it.
 */
export function currentMachineSelection(): Set<string> | null {
  const { machineSelections, activeEngineId } = useVisualizerStore.getState();
  return selectedIds(machineSelections, activeEngineId);
}
