import { engineStorageKey } from '../windowBinding';
import { boundFetch } from '../windowBinding';
/**
 * MachineGraphView - Visualization of machines as computational nodes
 *
 * Shows machines with their perceptual space input/output mappings
 * and visualizes the flow of data through the system.
 */

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import * as d3 from 'd3';
import { useVisualizerStore, currentMachineSelection } from '../store';
import { filterGraph } from '../machineSelection';
import { api } from '../api';
import type { PEA2AStatus, PEIntegrationsStatus } from '../types';
import {
  classifyMachine, DOMAINS, DOMAIN_ORDER, DomainId,
  getNodeRole, NodeRole, OPENCLAW_PS_REGION,
  portalNodeId, isPortalNode, PortalNodeMetadata, buildDomainPortals,
  isA2AAgentNode, MCP_GATEWAY_NODE_ID, isMcpGatewayNode,
  isExternalInterconnectNode, portalDisplayLabel, buildExternalInterconnects,
  type A2AAgentNodeMetadata, type McpGatewayNodeMetadata, type PortalTransportLabel,
  domainLabel as getDomainLabel,
} from './machineDomains';
import {
  composeFilters,
  ALL_FILTER_NODE_TYPES,
  semanticLaneKey,
  semanticLaneLabel,
} from './graphFilters';
import { GraphFilterPanel } from './GraphFilterPanel';
import { buildPeSourceGroups, routeArcsToBuses, peSourceColor, peSourceNodeId, type ArcTargetInfo } from './peSourceArcs';
import { vizTheme } from '../styles/vizTheme';
import { useTheme } from '../contexts/ThemeContext';
import { Graph3DView } from './Graph3DView';
import { Graph3DToggle } from './Graph3DToggle';
import { useGraph3DMachineHover } from '../hooks/useGraph3DMachineHover';
import './MachineGraphView.css';
import './VisLegend.css';

interface MachineNode {
  id: string;
  name: string;
  description: string;
  inputMapping: { offset: number; length: number };
  outputMapping: { offset: number; length: number };
  metadata: Record<string, any>;
  // Domain classification — drives cluster hulls and per-node color accents.
  domain?: DomainId;
  role?: NodeRole | 'openclaw-virtual' | 'a2a-agent' | 'mcp-gateway' | 'pe-source';
}

interface MachineEdge {
  source: string;
  target: string;
  sourceRegion: { offset: number; length: number };
  targetRegion: { offset: number; length: number };
  overlap: boolean;
  isAcpEdge?: boolean;
  isA2AEdge?: boolean;
  isMcpEdge?: boolean;
  isBusEdge?: boolean;
  isCrossDomain?: boolean;
  isPeSourceEdge?: boolean;
  peOrigin?: string;
  peSourceCount?: number;
  peMachineCount?: number;
}

interface MachineGraphData {
  nodes: MachineNode[];
  edges: MachineEdge[];
  perceptualSpaceDimension: number;
  totalMachines?: number;
}

interface PortalTooltipState {
  transportLabel: PortalTransportLabel;
  domainId: DomainId;
  domainLabel: string;
  domainColor: string;
  x: number; y: number;
  dispatchers: Array<{ id: string; name: string }>;
  buses: Array<{ id: string; name: string; psIn: string; psOut: string }>;
  semanticLanes: Array<{ fromDomain: string; toDomain: string }>;
  acpPsRegion: string;
}

interface A2ATooltipState {
  meta: A2AAgentNodeMetadata;
  x: number;
  y: number;
}

interface McpTooltipState {
  meta: McpGatewayNodeMetadata;
  x: number;
  y: number;
}

interface SimulationStep {
  stepNumber: number;
  timestamp: number;
  perceptualSpace: number[];
  machineResults: Record<string, {
    machineId: string;
    machineName: string;
    inputEvent: number[];
    outputVector: number[] | null;
    inputRegion: { offset: number; length: number };
    outputRegion: { offset: number; length: number } | null;
    transitionResult?: {
      sequenceResults?: Record<string, {
        activatedEvents?: string[];
        matchedEvents?: string[];
      }>;
    };
  }>;
  activeRegions: Array<{
    offset: number;
    length: number;
    machineId: string;
    type: 'input' | 'output';
  }>;
}

// ── Machine color state ──────────────────────────────────────────────────────
// idle   → no meaningful transition this step
// active → sequence advanced (vectors activated) but no output yet
// fired  → final event matched, output vector produced
type MachineColorState = 'idle' | 'active' | 'fired';

function getMachineColorState(
  result: SimulationStep['machineResults'][string] | undefined,
): MachineColorState {
  if (!result) return 'idle';
  if (result.outputVector !== null && result.outputVector !== undefined) return 'fired';
  const seqResults = result.transitionResult?.sequenceResults;
  if (seqResults) {
    for (const sr of Object.values(seqResults)) {
      if ((sr.activatedEvents ?? []).length > 0) return 'active';
    }
  }
  return 'idle';
}

// Default (dark-theme) fallbacks — overridden at runtime via colorsRef
const CARD_FIRED_FILL_DEFAULT   = '#2d0808';
const CARD_FIRED_STROKE_DEFAULT = '#ef4444';
const EDGE_IDLE_COLOR_DEFAULT   = '#8ab4cc';
const BUS_STROKE_DEFAULT        = '#60b4f8';
const OPENCLAW_STROKE_DEFAULT   = '#ff6b35';
const OPENCLAW_FILL_DEFAULT     = 'rgba(255,107,53,0.12)';
const ACP_EDGE_COLOR_DEFAULT    = '#ff6b35';
const A2A_NODE_COLOR_DEFAULT    = '#14b8a6';
const A2A_FILL_COLOR_DEFAULT    = 'rgba(20,184,166,0.14)';
const A2A_EDGE_COLOR_DEFAULT    = '#14b8a6';
const MCP_NODE_COLOR_DEFAULT    = '#eab308';
const MCP_FILL_COLOR_DEFAULT    = 'rgba(234,179,8,0.14)';
const MCP_EDGE_COLOR_DEFAULT    = '#eab308';
const BUS_EDGE_COLOR_DEFAULT    = '#60b4f8';

function hexagonPoints(r: number): string {
  return Array.from({ length: 6 }, (_, i) => {
    const a = (i * 60 - 30) * Math.PI / 180;
    return `${r * Math.cos(a)},${r * Math.sin(a)}`;
  }).join(' ');
}

function octagonPoints(r: number): string {
  return Array.from({ length: 8 }, (_, i) => {
    const a = (i * 45 + 22.5) * Math.PI / 180;
    return `${r * Math.cos(a)},${r * Math.sin(a)}`;
  }).join(' ');
}

function diamondPoints(hw: number, hh: number): string {
  return `0,${-hh} ${hw},0 0,${hh} ${-hw},0`;
}

// When node count exceeds this threshold, switch to compact circle layout.
const COMPACT_MODE_THRESHOLD = 100;
const COMPACT_R = 16;  // circle radius (px) in compact mode

// ---------------------------------------------------------------------------
// Sequence tooltip — extracted to a shared module so every graph view
// reuses the identical interactive panel.
// ---------------------------------------------------------------------------

import {
  SequenceTooltip,
  EMPTY_LIVE,
  fetchTooltipMachineData,
  stepToTooltipLive,
} from './MachineSequenceTooltip';
import { FloatingTooltip } from './FloatingTooltip';
import { useOnEngineSwitch, isStaleStep } from '../hooks/useOnEngineSwitch';
import type {
  TooltipState,
  TooltipMachineData,
  TooltipLiveResult,
} from './MachineSequenceTooltip';

// ---------------------------------------------------------------------------
// Layout persistence
// ---------------------------------------------------------------------------

const LAYOUT_KEY = 'machine-graph-layout';

/**
 * Rescale a node coordinate proportionally when the graph container changes
 * size (e.g. hiding or showing the domain tree navigator, Manager#493), so
 * domain clusters expand into reclaimed width instead of staying bunched on
 * the left.
 */
export function rescaleCoordinate(
  coord: number | undefined,
  prevSpan: number,
  nextSpan: number,
): number | undefined {
  if (coord === undefined || prevSpan <= 0 || nextSpan <= 0) return coord;
  return (coord / prevSpan) * nextSpan;
}

function loadLayout(key: string): Record<string, { fx: number; fy: number }> {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function saveLayout(nodes: d3.SimulationNodeDatum[], key: string): void {
  const layout: Record<string, { fx: number; fy: number }> = {};
  for (const n of nodes as any[]) {
    if (n.fx != null && n.fy != null) {
      layout[n.id] = { fx: n.fx, fy: n.fy };
    }
  }
  try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const MachineGraphView: React.FC = () => {
  const { tokens: themeTokens, themeId } = useTheme();

  // Theme-reactive color snapshot — updated before every layout rebuild
  interface GraphColors {
    cardFiredFill:   string; cardFiredStroke: string;
    edgeIdle:        string; busStroke:       string;
    openclawStroke:  string; openclawFill:    string;
    acpEdge:         string; busEdge:         string;
    a2aNode:         string; a2aFill:         string; a2aEdge: string;
    mcpNode:         string; mcpFill:         string; mcpEdge: string;
  }
  const colorsRef = useRef<GraphColors>({
    cardFiredFill:   CARD_FIRED_FILL_DEFAULT,
    cardFiredStroke: CARD_FIRED_STROKE_DEFAULT,
    edgeIdle:        EDGE_IDLE_COLOR_DEFAULT,
    busStroke:       BUS_STROKE_DEFAULT,
    openclawStroke:  OPENCLAW_STROKE_DEFAULT,
    openclawFill:    OPENCLAW_FILL_DEFAULT,
    acpEdge:         ACP_EDGE_COLOR_DEFAULT,
    busEdge:         BUS_EDGE_COLOR_DEFAULT,
    a2aNode:         A2A_NODE_COLOR_DEFAULT,
    a2aFill:         A2A_FILL_COLOR_DEFAULT,
    a2aEdge:         A2A_EDGE_COLOR_DEFAULT,
    mcpNode:         MCP_NODE_COLOR_DEFAULT,
    mcpFill:         MCP_FILL_COLOR_DEFAULT,
    mcpEdge:         MCP_EDGE_COLOR_DEFAULT,
  });

  const svgRef       = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // D3 objects that must persist across step updates
  const nodeSelRef      = useRef<d3.Selection<SVGGElement, MachineNode, SVGGElement, unknown> | null>(null);
  const linkSelRef      = useRef<d3.Selection<SVGPathElement, any, SVGGElement, unknown> | null>(null);
  const linkLabelSelRef = useRef<d3.Selection<SVGTextElement, any, SVGGElement, unknown> | null>(null);
  const stepTextRef     = useRef<d3.Selection<SVGTextElement, MachineNode, SVGGElement, unknown> | null>(null);
  const mqttBadgeSelRef = useRef<d3.Selection<SVGGElement, MachineNode, SVGGElement, unknown> | null>(null);
  const simRef          = useRef<d3.Simulation<MachineNode & d3.SimulationNodeDatum, undefined> | null>(null);
  const zoomTransformRef  = useRef<d3.ZoomTransform | null>(null);
  const lastInnerDimsRef  = useRef<{ innerWidth: number; innerHeight: number } | null>(null);
  const compactModeRef    = useRef(false);

  const [tooltip,     setTooltip]     = useState<TooltipState | null>(null);
  const [portalTooltip, setPortalTooltip] = useState<PortalTooltipState | null>(null);
  const [a2aTooltip, setA2ATooltip] = useState<A2ATooltipState | null>(null);
  const [mcpTooltip, setMcpTooltip] = useState<McpTooltipState | null>(null);
  const tooltipCacheRef = useRef<Map<string, TooltipMachineData>>(new Map());
  const tooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showTooltipRef  = useRef<(id: string, name: string, x: number, y: number) => void>(() => {});

  const [graphData,   setGraphData]   = useState<MachineGraphData | null>(null);
  const [currentStep, setCurrentStep] = useState<SimulationStep | null>(null);
  const [a2aStatus, setA2AStatus] = useState<PEA2AStatus | null>(null);
  const [integrationsStatus, setIntegrationsStatus] = useState<PEIntegrationsStatus | null>(null);
  const [pendingAsksCount, setPendingAsksCount] = useState(0);

  // Nothing collected from the previous engine survives a switch (#250).
  const layoutEngineId = useVisualizerStore(state => state.activeEngineId);
  const layoutKey = engineStorageKey(LAYOUT_KEY, layoutEngineId);
  const activeEngineRef = useOnEngineSwitch(() => {
    tooltipCacheRef.current.clear();
    setTooltip(null);
    setPortalTooltip(null);
    setA2ATooltip(null);
    setMcpTooltip(null);
    setCurrentStep(null);
    setA2AStatus(null);
    setIntegrationsStatus(null);
    setPendingAsksCount(0);
  });

  // Fetch PE A2A status, PE integrations status, and pending ACS asks (#489).
  // Tagged with activeEngineRef so late responses from a previous engine are
  // dropped, and rejected fetches clear stale data rather than retaining it (#250).
  useEffect(() => {
    let cancelled = false;
    const loadInterconnects = async () => {
      const engineAtStart = activeEngineRef.current;
      const [a2aRes, intRes, asksRes] = await Promise.allSettled([
        api.getPEA2AStatus(),
        api.getPEIntegrationsStatus(),
        api.getPEA2AAsks('pending'),
      ]);
      if (cancelled || activeEngineRef.current !== engineAtStart) return;
      if (a2aRes.status === 'fulfilled') {
        const next = a2aRes.value;
        setA2AStatus(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      } else {
        setA2AStatus(null);
      }
      if (intRes.status === 'fulfilled') {
        const next = intRes.value;
        setIntegrationsStatus(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      } else {
        setIntegrationsStatus(null);
      }
      if (asksRes.status === 'fulfilled') {
        const count = Array.isArray(asksRes.value?.asks) ? asksRes.value.asks.length : 0;
        setPendingAsksCount(prev => (prev === count ? prev : count));
      } else {
        setPendingAsksCount(0);
      }
    };
    loadInterconnects();
    const t = setInterval(loadInterconnects, 20_000);
    const onSwitch = () => { loadInterconnects(); };
    window.addEventListener('re:engine-switched', onSwitch);
    return () => {
      cancelled = true;
      clearInterval(t);
      window.removeEventListener('re:engine-switched', onSwitch);
    };
  }, [activeEngineRef]);

  const openClawEnabled = Boolean(
    integrationsStatus?.acp?.enabled || integrationsStatus?.openclaw?.enabled,
  );

  // PE sources — feed-forward provenance arcs (Manager#27).
  const [peSources, setPeSources] = useState<Array<{
    type: string; active: boolean; origin?: string;
    region?: { offset: number; length: number };
  }>>([]);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const r = await boundFetch('/api/pe/sources');
        if (!r.ok) return;
        const j = await r.json();
        if (cancelled) return;
        const raw: any[] = Array.isArray(j.sources) ? j.sources : [];
        // Arc-relevant fields only; identity-stable so the poll never
        // rebuilds the d3 simulation for a no-op.
        const next = raw.map(src => ({
          type: src.type, active: src.active, origin: src.origin, region: src.region,
        }));
        setPeSources(prev =>
          JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
      } catch { /* PE unreachable — keep last known sources */ }
    };
    load();
    const t = setInterval(load, 20_000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);
  const peSensorSources = useMemo(
    () => peSources.filter(s => s.type === 'sensor' && s.active && !!s.region),
    [peSources],
  );
  const [error,       setError]       = useState<string | null>(null);
  const [dimensions,  setDimensions]  = useState({ width: 1200, height: 600 });
  const [legendOpen,  setLegendOpen]  = useState(false);
  const [is3D,        setIs3D]        = useState(false);
  // Incrementing this forces a full layout rebuild (Reset Layout)
  const [layoutEpoch, setLayoutEpoch] = useState(0);

  // SVG is hidden until the simulation fully settles. On warm restarts
  // (saved zoom + saved positions) we reveal immediately.
  const [isReady, setIsReady] = useState(() => {
    const { graphZoomState } = useVisualizerStore.getState();
    return graphZoomState !== null && Object.keys(loadLayout(layoutKey)).length > 0;
  });

  const ws               = useVisualizerStore(state => state.ws);
  const loadMachine      = useVisualizerStore(state => state.loadMachine);
  const setGraphZoomState = useVisualizerStore(state => state.setGraphZoomState);
  const selectedDomains  = useVisualizerStore(state => state.selectedDomains);
  const selectedDomainsRef = useRef(selectedDomains);
  useEffect(() => { selectedDomainsRef.current = selectedDomains; }, [selectedDomains]);
  const toggleDomain     = useVisualizerStore(state => state.toggleDomain);
  const setAllDomains    = useVisualizerStore(state => state.setAllDomains);
  const loadMachineRef = useRef(loadMachine);
  useEffect(() => { loadMachineRef.current = loadMachine; }, [loadMachine]);

  // Graph filter state (toggle actions live in GraphFilterPanel; MachineGraphView
  // only needs the state for D3 visibility updates and MQTT badge sync)
  const graphFilters       = useVisualizerStore(state => state.graphFilters);
  const graphFiltersRef    = useRef(graphFilters);
  useEffect(() => { graphFiltersRef.current = graphFilters; }, [graphFilters]);
  const setMqttMachineIds  = useVisualizerStore(state => state.setMqttMachineIds);

  // All semantic lanes available in the current graph — populated after layout build
  const [availableSemanticLanes, setAvailableSemanticLanes] = useState<Array<{ key: string; label: string }>>([]);

  // Snapshot of all sim nodes/edges for filter recomputation without layout rebuild
  const simNodesRef = useRef<Array<{ id: string; role?: string; domain?: string; inputMapping?: { offset: number; length: number } }>>([]);
  const simEdgesRef = useRef<Array<{ source: any; target: any }>>([]);

  // ── MQTT machine IDs fetch ─────────────────────────────────────────────────
  useEffect(() => {
    boundFetch('/api/pe/mqtt/mappings')
      .then(r => r.ok ? r.json() : null)
      .then((data: any) => {
        if (!data) return;
        const mappings: any[] = Array.isArray(data) ? data : (data.mappings ?? []);
        const ids = new Set<string>(
          mappings
            .map((m: any) => m.machineId ?? m.machine_id ?? m.machine ?? null)
            .filter(Boolean),
        );
        if (ids.size > 0) setMqttMachineIds(ids);
      })
      .catch(() => {/* MQTT mappings optional */});
  // Re-fetch when engine switches
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handler = () => {
      boundFetch('/api/pe/mqtt/mappings')
        .then(r => r.ok ? r.json() : null)
        .then((data: any) => {
          if (!data) return;
          const mappings: any[] = Array.isArray(data) ? data : (data.mappings ?? []);
          const ids = new Set<string>(
            mappings
              .map((m: any) => m.machineId ?? m.machine_id ?? m.machine ?? null)
              .filter(Boolean),
          );
          if (ids.size > 0) setMqttMachineIds(ids);
        })
        .catch(() => {});
    };
    window.addEventListener('re:engine-switched', handler);
    return () => window.removeEventListener('re:engine-switched', handler);
  }, [setMqttMachineIds]);

  // ── Data fetch ─────────────────────────────────────────────────────────────
  const fetchGraphData = useCallback(async () => {
    try {
      const response = await boundFetch('/api/machine-graph');
      if (!response.ok) {
        setError(`Failed to load machine graph (HTTP ${response.status})`);
        return;
      }
      const result = await response.json();
      if (Array.isArray(result.nodes)) {
        // Narrowed to the machines Visualizer Settings selects (#390).
        setGraphData(filterGraph(result as MachineGraphData, currentMachineSelection()));
        setError(null);
      } else {
        setError(result.error || 'Failed to load machine graph');
      }
    } catch (err: any) {
      setError(`Error fetching graph data: ${err.message}`);
    }
  }, []);

  useEffect(() => { fetchGraphData(); }, [fetchGraphData]);

  useEffect(() => {
    const handler = () => { fetchGraphData(); };
    window.addEventListener('re:engine-switched', handler);
    return () => window.removeEventListener('re:engine-switched', handler);
  }, [fetchGraphData]);

  // Refetch when the machine set changes under the view: a load, import or
  // create (#307). The mount fetch above covers the first render.
  const machinesVersion = useVisualizerStore(state => state.machinesVersion);
  const seenMachinesVersion = useRef(machinesVersion);
  useEffect(() => {
    if (machinesVersion === seenMachinesVersion.current) return;
    seenMachinesVersion.current = machinesVersion;
    fetchGraphData();
  }, [machinesVersion, fetchGraphData]);

  // ── Container resize ───────────────────────────────────────────────────────
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setDimensions({ width, height: Math.max(height - 140, 400) });
        }
      }
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // ── WebSocket step updates ─────────────────────────────────────────────────
  useEffect(() => {
    if (!ws) return;
    const handleMessage = (event: MessageEvent) => {
      const data = JSON.parse(event.data);
      if (data.type === 'perceptual-simulation-stepped') {
        if (isStaleStep(data, activeEngineRef.current)) return;
        setCurrentStep(data.step);
      } else if (data.type === 'perceptual-simulation-reset') {
        setCurrentStep(null);
      }
    };
    ws.addEventListener('message', handleMessage);
    return () => ws.removeEventListener('message', handleMessage);
  }, [ws]);

  // ── Reset layout ───────────────────────────────────────────────────────────
  const handleResetLayout = useCallback(() => {
    try { localStorage.removeItem(layoutKey); } catch { /* ignore */ }
    zoomTransformRef.current = null;
    setGraphZoomState(null);
    setIsReady(false);
    setLayoutEpoch(e => e + 1);
  }, [setGraphZoomState, layoutKey]);

  // ── Tooltip data fetch ─────────────────────────────────────────────────────
  const showTooltip = useCallback((id: string, name: string, x: number, y: number) => {
    setPortalTooltip(null);
    setA2ATooltip(null);
    setMcpTooltip(null);
    setTooltip(prev => {
      if (prev?.pinned) return prev;
      return { machineId: id, name, x, y, pinned: false, data: null };
    });

    const cached = tooltipCacheRef.current.get(id);
    if (cached) {
      setTooltip(prev => prev?.machineId === id ? { ...prev, data: cached } : prev);
      return;
    }

    // Shared with every view that opens the CES graph (#250). A failed export
    // resolves with `error`, which the panel shows; only successes are cached.
    fetchTooltipMachineData(id, name).then(data => {
      if (!data.error) tooltipCacheRef.current.set(id, data);
      setTooltip(prev => prev?.machineId === id ? { ...prev, data } : prev);
    });
  }, []);

  useEffect(() => { showTooltipRef.current = showTooltip; }, [showTooltip]);

  const showPortalTooltip = useCallback((meta: PortalNodeMetadata, x: number, y: number) => {
    setTooltip(prev => (prev?.pinned ? prev : null));
    setA2ATooltip(null);
    setMcpTooltip(null);
    setPortalTooltip({
      transportLabel: meta.transportLabel,
      domainId: meta.domainId,
      domainLabel: meta.domainLabel,
      domainColor: meta.domainColor,
      x,
      y,
      dispatchers: meta.dispatchers,
      buses: meta.buses,
      semanticLanes: meta.semanticLanes,
      acpPsRegion: meta.acpPsRegion,
    });
  }, []);
  const showPortalTooltipRef = useRef(showPortalTooltip);
  useEffect(() => { showPortalTooltipRef.current = showPortalTooltip; }, [showPortalTooltip]);

  const showA2ATooltip = useCallback((meta: A2AAgentNodeMetadata, x: number, y: number) => {
    setTooltip(prev => (prev?.pinned ? prev : null));
    setPortalTooltip(null);
    setMcpTooltip(null);
    setA2ATooltip({ meta, x, y });
  }, []);
  const showA2ATooltipRef = useRef(showA2ATooltip);
  useEffect(() => { showA2ATooltipRef.current = showA2ATooltip; }, [showA2ATooltip]);

  const showMcpTooltip = useCallback((meta: McpGatewayNodeMetadata, x: number, y: number) => {
    setTooltip(prev => (prev?.pinned ? prev : null));
    setPortalTooltip(null);
    setA2ATooltip(null);
    setMcpTooltip({ meta, x, y });
  }, []);
  const showMcpTooltipRef = useRef(showMcpTooltip);
  useEffect(() => { showMcpTooltipRef.current = showMcpTooltip; }, [showMcpTooltip]);

  const portalMetadataById = useMemo(
    () => (graphData
      ? buildDomainPortals(graphData.nodes, graphData.edges, { openClawEnabled })
      : new Map<string, PortalNodeMetadata>()),
    [graphData, openClawEnabled],
  );
  const portalMetadataByIdRef = useRef(portalMetadataById);
  useEffect(() => { portalMetadataByIdRef.current = portalMetadataById; }, [portalMetadataById]);
  const portalMeta = useCallback(
    (id: string) => portalMetadataById.get(id),
    [portalMetadataById],
  );

  const externalInterconnects = useMemo(() => {
    if (!graphData) {
      return { a2aAgents: new Map<string, A2AAgentNodeMetadata>(), mcpGateway: null, edges: [] };
    }
    const portalDomains = Array.from(portalMetadataById.values()).map(p => p.domainId);
    return buildExternalInterconnects(graphData.nodes, {
      a2aStatus,
      integrationsStatus,
      pendingAsksCount,
      openClawEnabled,
      portalDomains,
    });
  }, [graphData, portalMetadataById, a2aStatus, integrationsStatus, pendingAsksCount, openClawEnabled]);

  const externalInterconnectsRef = useRef(externalInterconnects);
  useEffect(() => { externalInterconnectsRef.current = externalInterconnects; }, [externalInterconnects]);

  // Structural key so telemetry-only ticks do not restart the D3 simulation.
  const externalTopologyKey = useMemo(() => {
    const agents = Array.from(externalInterconnects.a2aAgents.keys()).sort().join(',');
    const mcp = externalInterconnects.mcpGateway ? 'mcp:1' : 'mcp:0';
    return `${openClawEnabled ? 'oc:1' : 'oc:0'}|${agents}|${mcp}`;
  }, [externalInterconnects, openClawEnabled]);

  const a2aMeta = useCallback(
    (id: string) => externalInterconnects.a2aAgents.get(id),
    [externalInterconnects],
  );
  const mcpMeta = useCallback(
    (id: string) => (isMcpGatewayNode(id) ? (externalInterconnects.mcpGateway ?? undefined) : undefined),
    [externalInterconnects],
  );

  // 3D hover → the same machine, portal, A2A, and MCP tooltips the 2D SVG handlers open (#90, #488, #489).
  const machineName = useCallback(
    (id: string) => graphData?.nodes.find(n => n.id === id)?.name,
    [graphData],
  );
  const dismissTooltip = useCallback(() => {
    setTooltip(prev => (prev?.pinned ? prev : null));
    setPortalTooltip(null);
    setA2ATooltip(null);
    setMcpTooltip(null);
  }, []);
  const handle3DMachineHover = useGraph3DMachineHover({
    containerRef, timerRef: tooltipTimerRef, showTooltipRef,
    machineName,
    portalMeta, showPortalTooltipRef,
    a2aMeta, showA2ATooltipRef,
    mcpMeta, showMcpTooltipRef,
    dismiss: dismissTooltip,
  });

  // ── Shared domain-visibility filter ──────────────────────────────────────────
  // Called after layout rebuild AND whenever selectedDomains changes so that
  // nodes, edges (including cross-domain arcs), edge labels, hulls, and domain
  // anchor labels are all toggled consistently.
  const applyDomainFilter = useCallback(() => {
    if (!svgRef.current) return;
    const domains = selectedDomainsRef.current;
    const selected = new Set(domains);
    const allSelected = domains.length === DOMAIN_ORDER.length;

    const isNodeDomainVisible = (d: MachineNode): boolean => {
      if (allSelected) return true;
      if (isA2AAgentNode(d.id) || isMcpGatewayNode(d.id) || d.role === 'pe-source') {
        return selected.size > 0;
      }
      return selected.has(d.domain ?? 'general');
    };

    if (nodeSelRef.current) {
      nodeSelRef.current
        .style('opacity', (d: MachineNode) =>
          isNodeDomainVisible(d) ? 1 : 0.04)
        .style('pointer-events', (d: MachineNode) =>
          isNodeDomainVisible(d) ? 'all' : 'none');
    }

    const isEndpointVisible = (ep: any): boolean => {
      if (!ep || typeof ep !== 'object') return true;
      return isNodeDomainVisible(ep as MachineNode);
    };

    const isLinkVisible = (d: any): boolean => {
      if (allSelected) return true;
      return isEndpointVisible(d.source) && isEndpointVisible(d.target);
    };

    if (linkSelRef.current) {
      linkSelRef.current
        .style('display', (d: any) => isLinkVisible(d) ? null : 'none');
    }
    if (linkLabelSelRef.current) {
      linkLabelSelRef.current
        .style('display', (d: any) => isLinkVisible(d) ? null : 'none');
    }
    d3.select(svgRef.current)
      .selectAll<SVGPathElement, { domainId: DomainId }>('path.domain-hull')
      .style('opacity', d => allSelected || selected.has(d.domainId) ? 1 : 0);
    d3.select(svgRef.current)
      .selectAll<SVGTextElement, DomainId>('.domain-labels text')
      .style('opacity', (d: DomainId) => allSelected || selected.has(d) ? 1 : 0);
  }, []);

  // ── Graph filter application ────────────────────────────────────────────────
  // Called whenever graphFilters changes. Computes visible node/edge sets then
  // applies opacity via D3 selections without rebuilding the layout.
  const applyGraphFilter = useCallback(() => {
    if (!svgRef.current) return;
    const filters = graphFiltersRef.current;
    const nodes = simNodesRef.current as any[];
    const edges = simEdgesRef.current as any[];
    if (nodes.length === 0) return;

    const { visibleNodeIds, visibleEdgeIds } = composeFilters(nodes, edges, filters);
    const isFiltered = visibleNodeIds.size < nodes.length;

    const hiddenOpacity   = 0.04;
    const visibleOpacity  = 1;

    if (nodeSelRef.current) {
      nodeSelRef.current
        .style('opacity', (d: any) =>
          visibleNodeIds.has(d.id) ? visibleOpacity : hiddenOpacity)
        .style('pointer-events', (d: any) =>
          visibleNodeIds.has(d.id) ? 'all' : 'none');
    }

    if (linkSelRef.current) {
      linkSelRef.current.style('display', (_d: any, i: number) =>
        !isFiltered || visibleEdgeIds.has(i) ? null : 'none',
      );
    }
    if (linkLabelSelRef.current) {
      linkLabelSelRef.current.style('display', (_d: any, i: number) =>
        !isFiltered || visibleEdgeIds.has(i) ? null : 'none',
      );
    }

    // Hull and label visibility: show domain if ≥1 visible node in it
    const visibleDomains = new Set(
      nodes.filter(n => visibleNodeIds.has(n.id)).map(n => n.domain ?? 'general'),
    );
    if (!isFiltered) {
      // Revert to domain-checkbox control when no graph filters active
      applyDomainFilter();
      return;
    }
    d3.select(svgRef.current)
      .selectAll<SVGPathElement, { domainId: DomainId }>('path.domain-hull')
      .style('opacity', d => visibleDomains.has(d.domainId) ? 1 : 0);
    d3.select(svgRef.current)
      .selectAll<SVGTextElement, DomainId>('.domain-labels text')
      .style('opacity', (d: DomainId) => visibleDomains.has(d) ? 1 : 0);
  }, [applyDomainFilter]);

  // ── Layout effect — only runs on structural changes, NOT on each step ──────
  useEffect(() => {
    // Sync theme-reactive colors into the closure-accessible ref before any D3 work
    colorsRef.current = {
      cardFiredFill:   themeTokens.card.firedFill,
      cardFiredStroke: themeTokens.card.firedStroke,
      edgeIdle:        themeTokens.edge.idle,
      busStroke:       themeTokens.bus.interconnectStroke,
      openclawStroke:  themeTokens.openclaw.edge,
      openclawFill:    themeTokens.openclaw.fill,
      acpEdge:         themeTokens.openclaw.edge,
      busEdge:         themeTokens.bus.interconnectStroke,
      a2aNode:         themeTokens.a2a.node,
      a2aFill:         themeTokens.a2a.fill,
      a2aEdge:         themeTokens.a2a.edge,
      mcpNode:         themeTokens.mcp.node,
      mcpFill:         themeTokens.mcp.fill,
      mcpEdge:         themeTokens.mcp.edge,
    };

    if (!svgRef.current || !graphData || graphData.nodes.length === 0) return;

    const svg    = d3.select(svgRef.current);
    svg.selectAll('*').remove();
    nodeSelRef.current      = null;
    linkSelRef.current      = null;
    linkLabelSelRef.current = null;
    stepTextRef.current     = null;
    mqttBadgeSelRef.current = null;
    simRef.current?.stop();
    simRef.current = null;

    const width  = dimensions.width;
    const height = dimensions.height;
    const margin = { top: 40, right: 40, bottom: 40, left: 40 };
    svg.attr('width', width).attr('height', height);

    const compact = graphData.nodes.length > COMPACT_MODE_THRESHOLD;
    compactModeRef.current = compact;

    // Arrowhead markers — compact mode uses smaller tips (circles are smaller than cards).
    const defs = svg.append('defs');
    ([
      { id: 'mgv-arrow',        fill: colorsRef.current.edgeIdle,     mw: compact ? 6 : 10 },
      { id: 'mgv-arrow-active', fill: themeTokens.edge.active,       mw: compact ? 5 :  7 },
      { id: 'mgv-arrow-acp',    fill: colorsRef.current.acpEdge,     mw: compact ? 5 :  7 },
      { id: 'mgv-arrow-a2a',    fill: colorsRef.current.a2aEdge,     mw: compact ? 5 :  7 },
      { id: 'mgv-arrow-mcp',    fill: colorsRef.current.mcpEdge,     mw: compact ? 5 :  7 },
      { id: 'mgv-arrow-bus',    fill: colorsRef.current.busEdge,     mw: compact ? 5 :  7 },
      { id: 'mgv-arrow-pe',     fill: '#94a3b8',                     mw: compact ? 5 :  7 },
    ] as const).forEach(({ id, fill, mw }) => {
      defs.append('marker')
        .attr('id', id)
        .attr('viewBox', '0 -5 10 10')
        .attr('refX', 10)
        .attr('refY', 0)
        .attr('markerWidth', mw)
        .attr('markerHeight', mw)
        .attr('orient', 'auto')
        .append('path')
        .attr('d', 'M0,-5L10,0L0,5')
        .attr('fill', fill);
    });

    // Outer group owned by zoom/pan; inner group owns margin translation
    const outerG = svg.append('g');
    const g      = outerG.append('g').attr('transform', `translate(${margin.left},${margin.top})`);
    const innerWidth  = width  - margin.left - margin.right;
    const innerHeight = height - margin.top  - margin.bottom;
    const prevInnerDims = lastInnerDimsRef.current;
    const resized = prevInnerDims !== null && (
      Math.abs(prevInnerDims.innerWidth - innerWidth) > 1
      || Math.abs(prevInnerDims.innerHeight - innerHeight) > 1
    );
    lastInnerDimsRef.current = { innerWidth, innerHeight };
    const rescaleX = (v: number | undefined) =>
      resized ? rescaleCoordinate(v, prevInnerDims!.innerWidth, innerWidth) : v;
    const rescaleY = (v: number | undefined) =>
      resized ? rescaleCoordinate(v, prevInnerDims!.innerHeight, innerHeight) : v;

    // ── Pan / zoom ─────────────────────────────────────────────────────────
    // d3-drag doesn't stop mousedown propagation, so a pan would start in
    // parallel with a hull-drag unless we teach zoom to ignore events whose
    // target is a domain hull (or a node — existing drag handles those).
    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.08, 4])
      .filter(event => {
        if (event.type === 'dblclick') return false;   // dblclick = navigate to machine
        const t = event.target as Element | null;
        if (t?.closest?.('.domain-hull')) return false;
        if (t?.closest?.('g.node')) return false;
        return true;
      })
      .on('zoom', (event) => {
        outerG.attr('transform', event.transform);
        zoomTransformRef.current = event.transform;
        const { k, x, y } = event.transform;
        useVisualizerStore.getState().setGraphZoomState({ k, x, y });
      });
    svg.call(zoom);
    // Restore zoom: prefer local ref (mid-session pan), then store (cross-mount).
    // On a container resize (e.g. hiding/showing the domain tree), re-fit to the
    // new bounds rather than keeping the prior viewport offset (#493).
    const storedZoom = useVisualizerStore.getState().graphZoomState;
    const restoreTransform = zoomTransformRef.current
      ?? (storedZoom ? d3.zoomIdentity.translate(storedZoom.x, storedZoom.y).scale(storedZoom.k) : null);
    if (!resized && restoreTransform) {
      svg.call(zoom.transform, restoreTransform);
      zoomTransformRef.current = restoreTransform;
    }

    // Restore saved positions before starting simulation. A node already on
    // screen keeps where the last layout left it, so a refetch after a load
    // adds the new machines without scattering the rest (#307). On container
    // resize (#493), scale prior positions proportionally with innerWidth/Height
    // so domain anchors expand across the full panel instead of bunching left.
    const savedLayout = loadLayout(layoutKey);
    const previous = new Map((simNodesRef.current as Array<{ id: string; x?: number; y?: number }>)
      .map(n => [n.id, n]));
    const spread = compact ? 60 : 160;
    const simNodes = graphData.nodes.map(n => {
      const saved = savedLayout[n.id];
      const prev = previous.get(n.id);
      const domain = classifyMachine(n).domain;
      const anchor = DOMAINS[domain ?? 'general'].anchor;
      const fx = saved?.fx !== undefined ? (rescaleX(saved.fx) ?? null) : null;
      const fy = saved?.fy !== undefined ? (rescaleY(saved.fy) ?? null) : null;
      return Object.assign({}, n, {
        domain,
        role: getNodeRole(n),
        x:  fx ?? rescaleX(prev?.x) ?? (anchor.x * innerWidth  + (Math.random() - 0.5) * spread),
        y:  fy ?? rescaleY(prev?.y) ?? (anchor.y * innerHeight + (Math.random() - 0.5) * spread),
        fx,
        fy,
      });
    }) as (MachineNode & d3.SimulationNodeDatum)[];

    const nodeById = new Map(simNodes.map(n => [n.id, n]));

    type SimEdge = Omit<MachineEdge, 'source' | 'target'> & {
      source: any; target: any; isBusEdge?: boolean; isCrossDomain?: boolean;
    };

    // Classify edges as bus or cross-domain
    const simEdges: SimEdge[] = graphData.edges.map(e => {
      const src = nodeById.get(e.source) ?? e.source;
      const tgt = nodeById.get(e.target) ?? e.target;
      const srcDomain = (typeof src === 'object' ? src.domain : null) ?? 'general';
      const tgtDomain = (typeof tgt === 'object' ? tgt.domain : null) ?? 'general';
      const srcRole   = (typeof src === 'object' ? src.role   : null) ?? 'standard';
      const tgtRole   = (typeof tgt === 'object' ? tgt.role   : null) ?? 'standard';
      return {
        ...e,
        source:        src,
        target:        tgt,
        isBusEdge:     srcRole === 'interconnect' || tgtRole === 'interconnect',
        isCrossDomain: srcDomain !== tgtDomain,
      };
    });

    // Snapshot nodes/edges for filter recomputation
    simNodesRef.current = simNodes;
    simEdgesRef.current = simEdges;

    // ── Per-domain agent portal nodes ────────────────────────────────────────
    // One virtual portal per domain that has agent-dispatchers. Sits inside the
    // domain hull and carries the shared PortalNodeMetadata (#488, #489).
    const domainPortals = buildDomainPortals(simNodes, simEdges, { openClawEnabled });
    const dispatchersByDomain = new Map<DomainId, typeof simNodes>();
    for (const n of simNodes) {
      if (n.role !== 'agent-dispatcher') continue;
      const dom = (n.domain ?? 'general') as DomainId;
      if (!dispatchersByDomain.has(dom)) dispatchersByDomain.set(dom, []);
      dispatchersByDomain.get(dom)!.push(n);
    }

    for (const [domain, dispatchers] of dispatchersByDomain) {
      const portalId = portalNodeId(domain);
      const domDef   = DOMAINS[domain];
      const portalMeta = domainPortals.get(portalId);
      if (!portalMeta) continue;

      // Initial position: domain anchor, slightly pulled toward canvas center
      const ax = domDef.anchor.x * innerWidth;
      const ay = domDef.anchor.y * innerHeight;

      const portalNode = Object.assign(
        {} as MachineNode & d3.SimulationNodeDatum,
        {
          id:            portalId,
          name:          `${portalMeta.transportLabel} · ${domDef.label}`,
          description:   `${portalMeta.transportLabel} — ${dispatchers.length} dispatcher(s), ${portalMeta.buses.length} bus(es)`,
          inputMapping:  OPENCLAW_PS_REGION,
          outputMapping: OPENCLAW_PS_REGION,
          metadata:      portalMeta,
          domain:        domain,
          role:          'openclaw-virtual' as const,
          x: ax, y: ay, fx: null, fy: null,
        },
      );
      simNodes.push(portalNode);
      nodeById.set(portalId, portalNode);

      for (const d of dispatchers) {
        simEdges.push({
          source:        d as any,
          target:        portalNode as any,
          sourceRegion:  d.outputMapping,
          targetRegion:  OPENCLAW_PS_REGION,
          overlap:       false,
          isAcpEdge:     openClawEnabled,
          isA2AEdge:     !openClawEnabled,
          isBusEdge:     false,
          isCrossDomain: false,
        } as SimEdge);
      }
    }

    // ── A2A agent & MCP gateway nodes (#489) ─────────────────────────────────
    const ext = externalInterconnectsRef.current;
    const a2aEntries = Array.from(ext.a2aAgents.entries());
    a2aEntries.forEach(([nodeId, meta], idx) => {
      const saved = savedLayout[nodeId];
      const prev = previous.get(nodeId);
      const yFrac = (idx + 1) / (a2aEntries.length + 1);
      const fx = saved?.fx !== undefined ? (rescaleX(saved.fx) ?? null) : null;
      const fy = saved?.fy !== undefined ? (rescaleY(saved.fy) ?? null) : null;
      const a2aNode = Object.assign(
        {} as MachineNode & d3.SimulationNodeDatum,
        {
          id:            nodeId,
          name:          `A2A · ${meta.agentName}`,
          description:   `A2A Agent (${meta.participation})`,
          inputMapping:  { offset: 0, length: 0 },
          outputMapping: { offset: 0, length: 0 },
          metadata:      meta,
          role:          'a2a-agent' as const,
          x:  fx ?? rescaleX(prev?.x) ?? (innerWidth * 0.96),
          y:  fy ?? rescaleY(prev?.y) ?? (innerHeight * (0.18 + yFrac * 0.56)),
          fx,
          fy,
        },
      );
      simNodes.push(a2aNode);
      nodeById.set(nodeId, a2aNode);
    });

    if (ext.mcpGateway) {
      const saved = savedLayout[MCP_GATEWAY_NODE_ID];
      const prev = previous.get(MCP_GATEWAY_NODE_ID);
      const fx = saved?.fx !== undefined ? (rescaleX(saved.fx) ?? null) : null;
      const fy = saved?.fy !== undefined ? (rescaleY(saved.fy) ?? null) : null;
      const mcpNode = Object.assign(
        {} as MachineNode & d3.SimulationNodeDatum,
        {
          id:            MCP_GATEWAY_NODE_ID,
          name:          ext.mcpGateway.label,
          description:   `${ext.mcpGateway.transport} (${ext.mcpGateway.mcpCallsTotal} calls)`,
          inputMapping:  { offset: 0, length: 0 },
          outputMapping: { offset: 0, length: 0 },
          metadata:      ext.mcpGateway,
          role:          'mcp-gateway' as const,
          x:  fx ?? rescaleX(prev?.x) ?? (innerWidth * 1.06),
          y:  fy ?? rescaleY(prev?.y) ?? (innerHeight * 0.50),
          fx,
          fy,
        },
      );
      simNodes.push(mcpNode);
      nodeById.set(MCP_GATEWAY_NODE_ID, mcpNode);
    }

    for (const edge of ext.edges) {
      const src = nodeById.get(edge.source);
      const tgt = nodeById.get(edge.target);
      if (!src || !tgt) continue;
      simEdges.push({
        source:        src as any,
        target:        tgt as any,
        sourceRegion:  src.outputMapping,
        targetRegion:  tgt.inputMapping,
        overlap:       false,
        isA2AEdge:     edge.kind === 'a2a-dispatch',
        isMcpEdge:     edge.kind === 'mcp-tool',
        isBusEdge:     false,
        isCrossDomain: false,
      } as SimEdge);
    }

    // ── PE-source provenance nodes (Manager#27) ─────────────────────────────
    // Integration-fed sensor sources grouped per provenance, with feed-forward
    // arcs into stimulated machines — aggregated onto domain buses (>=3
    // targets) or the domain OpenClaw portal for openclaw-fed groups.
    if (peSensorSources.length > 0) {
      const arcMachines = simNodes
        .filter(n => !isExternalInterconnectNode(n.id))
        .map(n => ({ id: n.id, perceptualMapping: { input: n.inputMapping } }));
      const peGroups = buildPeSourceGroups(peSensorSources, arcMachines);
      let gi = 0;
      for (const [origin, gr] of peGroups) {
        const peId = peSourceNodeId(origin);
        const angle = (gi++ / Math.max(1, peGroups.size)) * 2 * Math.PI - Math.PI / 2;
        const peNode = Object.assign(
          {} as MachineNode & d3.SimulationNodeDatum,
          {
            id:            peId,
            name:          `PE Sources · ${origin}`,
            description:   `${gr.sourceCount} ${origin} source(s) writing [${gr.envelope.offset}:${gr.envelope.offset + gr.envelope.length - 1}]`,
            inputMapping:  gr.envelope,
            outputMapping: gr.envelope,
            metadata:      { peOrigin: origin, peSourceCount: gr.sourceCount },
            role:          'pe-source' as const,
            x: innerWidth / 2 + innerWidth * 0.46 * Math.cos(angle),
            y: innerHeight / 2 + innerHeight * 0.46 * Math.sin(angle),
            fx: null, fy: null,
          },
        );
        simNodes.push(peNode);
        nodeById.set(peId, peNode);

        const targetInfo = new Map<string, ArcTargetInfo>();
        for (const targetId of gr.perTarget.keys()) {
          const tn = nodeById.get(targetId);
          if (!tn) continue;
          const dom = (tn.domain ?? 'general') as DomainId;
          const bus = simNodes.find(n =>
            n.role === 'interconnect' && (n.domain ?? 'general') === dom);
          const pid = portalNodeId(dom);
          targetInfo.set(targetId, {
            domain: dom,
            busId: bus?.id,
            portalId: nodeById.has(pid) ? pid : undefined,
          });
        }
        for (const arc of routeArcsToBuses(gr.perTarget, targetInfo, origin)) {
          const terminator = nodeById.get(arc.terminatorId);
          if (!terminator) continue;
          simEdges.push({
            source:         peNode as any,
            target:         terminator as any,
            sourceRegion:   gr.envelope,
            targetRegion:   arc.targetRegion,
            overlap:        false,
            isAcpEdge:      false,
            isBusEdge:      false,
            isCrossDomain:  false,
            isPeSourceEdge: true,
            peOrigin:       origin,
            peSourceCount:  arc.count,
            peMachineCount: arc.machineIds.length,
          } as SimEdge);
        }
      }
    }

    // Update snapshots to include portal and PE-source nodes/edges
    simNodesRef.current = simNodes;
    simEdgesRef.current = simEdges;

    // Collect all unique semantic lanes across all portal nodes
    const lanesSeen = new Set<string>();
    const allLanes: Array<{ key: string; label: string }> = [];
    for (const n of simNodes) {
      if (!isPortalNode(n.id)) continue;
      const meta = n.metadata as PortalNodeMetadata;
      if (!meta?.semanticLanes) continue;
      for (const lane of meta.semanticLanes) {
        const key = semanticLaneKey(lane.fromDomain, lane.toDomain);
        if (lanesSeen.has(key)) continue;
        lanesSeen.add(key);
        allLanes.push({
          key,
          label: semanticLaneLabel(key, d => getDomainLabel(d as DomainId)),
        });
      }
    }
    allLanes.sort((a, b) => a.label.localeCompare(b.label));
    setAvailableSemanticLanes(allLanes);

    // Domain anchors pull same-domain nodes toward a shared quadrant so the
    // hulls emerge as visible bubbles rather than tangled blobs in the center.
    const simulation = d3.forceSimulation(simNodes)
      .force('link', d3.forceLink(simEdges).id((d: any) => d.id).distance(compact ? 80 : 200))
      .force('charge', d3.forceManyBody().strength(compact ? -180 : -500))
      .force('collision', d3.forceCollide().radius(compact ? COMPACT_R + 8 : 80))
      .force('domainX', d3.forceX<MachineNode & d3.SimulationNodeDatum>(
        d => isA2AAgentNode(d.id)
          ? innerWidth * 0.98
          : isMcpGatewayNode(d.id)
            ? innerWidth * 1.08
            : DOMAINS[(d.domain ?? 'general')].anchor.x * innerWidth,
      ).strength(d => (isA2AAgentNode(d.id) || isMcpGatewayNode(d.id)) ? 0.25 : 0.16))
      .force('domainY', d3.forceY<MachineNode & d3.SimulationNodeDatum>(
        d => isA2AAgentNode(d.id) || isMcpGatewayNode(d.id)
          ? innerHeight * 0.50
          : DOMAINS[(d.domain ?? 'general')].anchor.y * innerHeight,
      ).strength(d => (isA2AAgentNode(d.id) || isMcpGatewayNode(d.id)) ? 0.08 : 0.16))
      .alphaDecay(0.02);

    simRef.current = simulation as any;

    // ── Semantic bus lanes — cross-domain coordination arcs ────────────────
    // Drawn behind hulls so domain regions still read clearly.
    // Compute domain pairs that have at least one cross-domain edge.
    const semanticLaneLayer = g.insert('g', ':first-child').attr('class', 'semantic-lanes');
    {
      const domainPairsSeen = new Set<string>();
      for (const e of simEdges) {
        if (!e.isCrossDomain) continue;
        const src = typeof e.source === 'object' ? e.source : nodeById.get(e.source as string);
        const tgt = typeof e.target === 'object' ? e.target : nodeById.get(e.target as string);
        if (!src || !tgt) continue;
        const srcD = (src as any).domain ?? 'general';
        const tgtD = (tgt as any).domain ?? 'general';
        if (srcD === tgtD) continue;
        const pairKey = [srcD, tgtD].sort().join('|');
        if (domainPairsSeen.has(pairKey)) continue;
        domainPairsSeen.add(pairKey);
        const ax = DOMAINS[srcD as DomainId].anchor.x * innerWidth;
        const ay = DOMAINS[srcD as DomainId].anchor.y * innerHeight;
        const bx = DOMAINS[tgtD as DomainId].anchor.x * innerWidth;
        const by = DOMAINS[tgtD as DomainId].anchor.y * innerHeight;
        const mx = (ax + bx) / 2;
        const my = (ay + by) / 2 - 80;
        semanticLaneLayer.append('path')
          .attr('d', `M${ax},${ay} Q${mx},${my} ${bx},${by}`)
          .attr('fill', 'none')
          .attr('stroke', DOMAINS[srcD as DomainId].color)
          .attr('stroke-width', 1.5)
          .attr('stroke-dasharray', '10,6')
          .attr('opacity', 0.14)
          .attr('pointer-events', 'none');
      }
    }

    // ── Domain hull layer — sits behind edges and nodes ─────────────────────
    // Insert the hull layer BEFORE the edges/nodes are appended so that it
    // renders underneath without stealing pointer events from card hits.
    const hullLayer = g.insert('g', ':first-child').attr('class', 'domain-hulls');

    // Faint anchor labels so empty clusters are still identifiable.
    const labelLayer = g.insert('g', ':first-child').attr('class', 'domain-labels');
    labelLayer.selectAll('text')
      .data(DOMAIN_ORDER)
      .join('text')
      .attr('x', d => DOMAINS[d].anchor.x * innerWidth)
      .attr('y', d => DOMAINS[d].anchor.y * innerHeight - 110)
      .attr('text-anchor', 'middle')
      .attr('font-size', '18px')
      .attr('font-weight', 700)
      .attr('letter-spacing', '3px')
      .attr('fill', d => DOMAINS[d].color)
      .attr('opacity', 0.18)
      .attr('pointer-events', 'none')
      .text(d => DOMAINS[d].label.toUpperCase());

    // Expand each node into its bounding box corners so the hull wraps it.
    // Compact: circles (uniform radius). Full: 160×100 cards.
    const HULL_PAD  = compact ? 8 : 20;
    const nodeHW    = compact ? COMPACT_R + HULL_PAD : 80 + HULL_PAD;
    const nodeHH    = compact ? COMPACT_R + HULL_PAD : 50 + HULL_PAD;
    const cornerPoints = (n: MachineNode & d3.SimulationNodeDatum): [number, number][] => {
      const x = n.x ?? 0, y = n.y ?? 0;
      return [
        [x - nodeHW, y - nodeHH],
        [x + nodeHW, y - nodeHH],
        [x + nodeHW, y + nodeHH],
        [x - nodeHW, y + nodeHH],
      ];
    };

    // ── Domain hull drag — translate every machine in the domain together ───
    let hullDragStarts: Map<string, { x: number; y: number }> = new Map();
    let hullDragOrigin = { x: 0, y: 0 };
    const hullDrag = d3.drag<SVGPathElement, { domainId: DomainId; hull: [number, number][] | null }>()
      .on('start', (event, d) => {
        if (!event.active) simulation.alphaTarget(0.05).restart();
        hullDragStarts = new Map();
        hullDragOrigin = { x: event.x, y: event.y };
        for (const n of simNodes) {
          if ((n.domain ?? 'general') === d.domainId) {
            hullDragStarts.set(n.id, { x: n.x ?? 0, y: n.y ?? 0 });
            n.fx = n.x ?? 0;
            n.fy = n.y ?? 0;
          }
        }
        (event.sourceEvent as Event)?.stopPropagation?.();
      })
      .on('drag', (event, d) => {
        const dx = event.x - hullDragOrigin.x;
        const dy = event.y - hullDragOrigin.y;
        for (const n of simNodes) {
          if ((n.domain ?? 'general') === d.domainId) {
            const start = hullDragStarts.get(n.id);
            if (!start) continue;
            n.fx = start.x + dx;
            n.fy = start.y + dy;
          }
        }
      })
      .on('end', (event) => {
        if (!event.active) simulation.alphaTarget(0);
        saveLayout(simNodes, layoutKey);
      });

    const drawHulls = () => {
      const byDomain = new Map<DomainId, (MachineNode & d3.SimulationNodeDatum)[]>();
      for (const d of DOMAIN_ORDER) byDomain.set(d, []);
      for (const n of simNodes) {
        if (isExternalInterconnectNode(n.id) || n.role === 'pe-source') continue;
        byDomain.get((n.domain ?? 'general'))!.push(n);
      }

      const hullData = DOMAIN_ORDER
        .map(domainId => {
          const group = byDomain.get(domainId)!;
          if (group.length === 0) return null;
          const pts: [number, number][] = [];
          for (const n of group) pts.push(...cornerPoints(n));
          const hull = pts.length >= 3 ? d3.polygonHull(pts) : pts;
          return { domainId, hull };
        })
        .filter((h): h is { domainId: DomainId; hull: [number, number][] | null } => h !== null);

      const sel = hullLayer.selectAll<SVGPathElement, typeof hullData[number]>('path.domain-hull')
        .data(hullData, (d: any) => d.domainId);

      sel.exit().remove();

      const enter = sel.enter().append('path')
        .attr('class', 'domain-hull')
        .attr('fill', d => DOMAINS[d.domainId].fill)
        .attr('stroke', d => DOMAINS[d.domainId].color)
        .attr('stroke-opacity', 0.75)
        .attr('stroke-width', 2.5)
        .attr('stroke-dasharray', '8,6')
        .attr('pointer-events', 'all')
        .style('cursor', 'grab')
        .on('mouseenter', (_event, d) => {
          useVisualizerStore.getState().setHoveredDomainId(d.domainId);
        })
        .on('mouseleave', () => {
          useVisualizerStore.getState().setHoveredDomainId(null);
        })
        .call(hullDrag as any);

      enter.merge(sel as any).attr('d', d => {
        if (!d.hull || d.hull.length === 0) return null;
        const line = d3.line<[number, number]>().curve(d3.curveCatmullRomClosed.alpha(0.6));
        return line(d.hull);
      });
    };

    // ── Edges ──────────────────────────────────────────────────────────────
    const link = g.append('g')
      .selectAll<SVGPathElement, typeof simEdges[0]>('path')
      .data(simEdges)
      .join('path')
      .attr('class', (d: any) =>
        `edge${d.isAcpEdge ? ' acp-edge' : ''}${d.isA2AEdge ? ' a2a-edge' : ''}${d.isMcpEdge ? ' mcp-edge' : ''}${d.isBusEdge ? ' bus-edge' : ''}${d.isPeSourceEdge ? ' pe-source-edge' : ''}`)
      .attr('fill', 'none')
      .attr('stroke', (d: any) =>
        d.isPeSourceEdge ? peSourceColor(d.peOrigin ?? 'sensor')
        : d.isMcpEdge ? colorsRef.current.mcpEdge
        : d.isA2AEdge ? colorsRef.current.a2aEdge
        : d.isAcpEdge ? colorsRef.current.acpEdge
        : d.isBusEdge ? colorsRef.current.busEdge
        : colorsRef.current.edgeIdle)
      .attr('stroke-width', (d: any) =>
        d.isPeSourceEdge ? 1.6
        : d.isA2AEdge || d.isMcpEdge ? 2.2
        : d.isAcpEdge ? 1.8
        : d.isBusEdge ? 3 : 2.5)
      .attr('stroke-dasharray', (d: any) =>
        d.isPeSourceEdge ? '2,3'
        : d.isMcpEdge ? '3,3'
        : d.isA2AEdge ? '5,3'
        : d.isAcpEdge ? '6,4' : '7,3')
      .attr('opacity', (d: any) =>
        d.isPeSourceEdge ? 0.7
        : d.isA2AEdge || d.isMcpEdge ? 0.85
        : d.isAcpEdge ? 0.75
        : d.isBusEdge ? 0.65 : 0.8)
      .attr('marker-end', (d: any) =>
        d.isPeSourceEdge ? 'url(#mgv-arrow-pe)'
        : d.isMcpEdge ? 'url(#mgv-arrow-mcp)'
        : d.isA2AEdge ? 'url(#mgv-arrow-a2a)'
        : d.isAcpEdge ? 'url(#mgv-arrow-acp)'
        : d.isBusEdge ? 'url(#mgv-arrow-bus)'
        : 'url(#mgv-arrow)');

    linkSelRef.current = link as any;

    const linkLabels = g.append('g')
      .selectAll<SVGTextElement, typeof simEdges[0]>('text')
      .data(compact ? [] : simEdges)
      .join('text')
      .attr('class', 'edge-label')
      .attr('font-size', '10px')
      .attr('fill', vizTheme.edge.label)
      .text((d: any) => {
        if (d.isA2AEdge) return 'A2A dispatch';
        if (d.isMcpEdge) return 'MCP tool';
        if (d.isPeSourceEdge) {
          return (d.peMachineCount ?? 1) > 1
            ? `${d.peSourceCount ?? 0} src ⇒ ${d.peMachineCount} machines`
            : `${d.peSourceCount ?? 0} src → [${d.targetRegion.offset}:${d.targetRegion.offset + d.targetRegion.length}]`;
        }
        const sr = d.sourceRegion ?? (d.source as any).outputMapping;
        const tr = d.targetRegion ?? (d.target as any).inputMapping;
        return sr && tr
          ? `[${sr.offset}:${sr.offset + sr.length}] → [${tr.offset}:${tr.offset + tr.length}]`
          : '';
      });

    linkLabelSelRef.current = linkLabels as any;

    // ── Nodes ──────────────────────────────────────────────────────────────
    const node = g.append('g')
      .selectAll<SVGGElement, MachineNode & d3.SimulationNodeDatum>('g')
      .data(simNodes)
      .join('g')
      .attr('class', (d: any) =>
        isPortalNode(d.id)       ? 'node openclaw-portal'
        : isA2AAgentNode(d.id)   ? 'node a2a-agent'
        : isMcpGatewayNode(d.id) ? 'node mcp-gateway'
        : d.role === 'pe-source' ? 'node pe-source'
        : 'node');

    nodeSelRef.current = node as any;

    // ── A2A Agent nodes (both modes, #489) ───────────────────────────────────
    const a2aNodeSel = node.filter((d: any) => isA2AAgentNode(d.id));
    a2aNodeSel.append('rect')
      .attr('width', compact ? 104 : 154).attr('height', compact ? 40 : 64)
      .attr('x', compact ? -52 : -77).attr('y', compact ? -20 : -32)
      .attr('rx', 12)
      .attr('fill', colorsRef.current.a2aFill)
      .attr('stroke', colorsRef.current.a2aNode)
      .attr('stroke-width', 2.5);
    a2aNodeSel.append('rect')
      .attr('width', compact ? 96 : 146).attr('height', compact ? 32 : 56)
      .attr('x', compact ? -48 : -73).attr('y', compact ? -16 : -28)
      .attr('rx', 9)
      .attr('fill', 'none')
      .attr('stroke', colorsRef.current.a2aNode)
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '4,3')
      .attr('opacity', 0.6);
    a2aNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? -5 : -12)
      .attr('font-size', compact ? '7px' : '9px').attr('font-weight', 700)
      .attr('fill', colorsRef.current.a2aNode)
      .attr('pointer-events', 'none')
      .text('◈ A2A AGENT');
    a2aNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? 8 : 6)
      .attr('font-size', compact ? '9px' : '12px').attr('font-weight', 700)
      .attr('fill', vizTheme.text.primary)
      .attr('pointer-events', 'none')
      .text((d: any) => {
        const label = String((d.metadata as A2AAgentNodeMetadata)?.agentName ?? d.name);
        return label.length > (compact ? 14 : 20) ? `${label.slice(0, compact ? 13 : 19)}…` : label;
      });
    a2aNodeSel.filter(() => !compact).append('text')
      .attr('text-anchor', 'middle').attr('y', 21)
      .attr('font-size', '9px')
      .attr('fill', vizTheme.text.secondary)
      .attr('pointer-events', 'none')
      .text((d: any) => {
        const m = d.metadata as A2AAgentNodeMetadata;
        return `${m.participation} · ${m.linkedDispatchers.length} disp`;
      });

    // ── MCP Gateway node (both modes, #489) ──────────────────────────────────
    const mcpNodeSel = node.filter((d: any) => isMcpGatewayNode(d.id));
    mcpNodeSel.append('polygon')
      .attr('points', octagonPoints(compact ? 24 : 46))
      .attr('fill', colorsRef.current.mcpFill)
      .attr('stroke', colorsRef.current.mcpNode)
      .attr('stroke-width', 2.5);
    mcpNodeSel.append('polygon')
      .attr('points', octagonPoints(compact ? 19 : 38))
      .attr('fill', 'none')
      .attr('stroke', colorsRef.current.mcpNode)
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '3,2')
      .attr('opacity', 0.65);
    mcpNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? -2 : -10)
      .attr('font-size', compact ? '8px' : '10px').attr('font-weight', 700)
      .attr('fill', colorsRef.current.mcpNode)
      .attr('pointer-events', 'none')
      .text('MCP');
    mcpNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? 9 : 6)
      .attr('font-size', compact ? '7px' : '10px').attr('font-weight', 600)
      .attr('fill', vizTheme.text.primary)
      .attr('pointer-events', 'none')
      .text((d: any) => (d.metadata as McpGatewayNodeMetadata)?.mcpWrapped ? 'ACS-Wrapped' : 'Gateway');
    mcpNodeSel.filter(() => !compact).append('text')
      .attr('text-anchor', 'middle').attr('y', 20)
      .attr('font-size', '9px')
      .attr('fill', vizTheme.text.secondary)
      .attr('pointer-events', 'none')
      .text((d: any) => `${(d.metadata as McpGatewayNodeMetadata)?.mcpCallsTotal ?? 0} calls`);

    // ── PE-source provenance pills (both modes) ──────────────────────────────
    const peNodeSel = node.filter((d: any) => d.role === 'pe-source');
    peNodeSel.append('rect')
      .attr('width', compact ? 96 : 130).attr('height', compact ? 36 : 50)
      .attr('x', compact ? -48 : -65).attr('y', compact ? -18 : -25)
      .attr('rx', 10)
      .attr('fill', (d: any) => `${peSourceColor(d.metadata?.peOrigin ?? 'sensor')}1a`)
      .attr('stroke', (d: any) => peSourceColor(d.metadata?.peOrigin ?? 'sensor'))
      .attr('stroke-width', 2)
      .attr('stroke-dasharray', '4,3');
    peNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? -4 : -8)
      .attr('font-size', compact ? '7px' : '9px').attr('font-weight', 700)
      .attr('fill', (d: any) => peSourceColor(d.metadata?.peOrigin ?? 'sensor'))
      .attr('pointer-events', 'none')
      .text('⇥ PE SOURCES');
    peNodeSel.append('text')
      .attr('text-anchor', 'middle').attr('y', compact ? 8 : 8)
      .attr('font-size', compact ? '9px' : '12px').attr('font-weight', 700)
      .attr('fill', vizTheme.text.primary)
      .attr('pointer-events', 'none')
      .text((d: any) => String(d.metadata?.peOrigin ?? 'sensor').toUpperCase());
    peNodeSel.filter(() => !compact).append('text')
      .attr('text-anchor', 'middle').attr('y', 20)
      .attr('font-size', '9px')
      .attr('fill', vizTheme.text.secondary)
      .attr('pointer-events', 'none')
      .text((d: any) => `${d.metadata?.peSourceCount ?? 0} src`);

    if (compact) {
      // ── Compact mode: role-differentiated shapes ─────────────────────────

      // Portal nodes: hexagon with domain color + orange ring + count badge
      node.filter((d: any) => isPortalNode(d.id))
        .append('polygon')
        .attr('points', hexagonPoints(22))
        .attr('fill', (d: any) => {
          const meta = d.metadata as PortalNodeMetadata;
          return `${meta.domainColor}22`;
        })
        .attr('stroke', colorsRef.current.openclawStroke)
        .attr('stroke-width', 2.5)
        .attr('stroke-dasharray', '5,3');

      node.filter((d: any) => isPortalNode(d.id))
        .append('polygon')
        .attr('points', hexagonPoints(16))
        .attr('fill', 'none')
        .attr('stroke', (d: any) => (d.metadata as PortalNodeMetadata).domainColor)
        .attr('stroke-width', 1.5);

      node.filter((d: any) => isPortalNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', -28)
        .attr('font-size', '8px')
        .attr('font-weight', 700)
        .attr('fill', colorsRef.current.openclawStroke)
        .attr('pointer-events', 'none')
        .text((d: any) => (d.metadata as PortalNodeMetadata).domainLabel.split(' ')[0]);

      node.filter((d: any) => isPortalNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', -18)
        .attr('font-size', '7px')
        .attr('fill', colorsRef.current.openclawStroke)
        .attr('opacity', 0.75)
        .attr('pointer-events', 'none')
        .text((d: any) => `⬡ ×${(d.metadata as PortalNodeMetadata).dispatcherCount}`);

      // Interconnect (mechanical bus): diamond shape with double ring
      node.filter((d: any) => d.role === 'interconnect')
        .append('polygon')
        .attr('points', diamondPoints(COMPACT_R + 4, COMPACT_R + 4))
        .attr('fill', 'rgba(96,180,248,0.10)')
        .attr('stroke', colorsRef.current.busStroke)
        .attr('stroke-width', 2);

      node.filter((d: any) => d.role === 'interconnect')
        .append('polygon')
        .attr('points', diamondPoints(COMPACT_R - 2, COMPACT_R - 2))
        .attr('fill', 'none')
        .attr('stroke', colorsRef.current.busStroke)
        .attr('stroke-width', 1)
        .attr('opacity', 0.45);

      node.filter((d: any) => d.role === 'interconnect')
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', COMPACT_R + 14)
        .attr('font-size', '7px')
        .attr('fill', colorsRef.current.busStroke)
        .attr('pointer-events', 'none')
        .text('BUS');

      // Agent-dispatcher: standard circle with ACP outer ring
      node.filter((d: any) => d.role === 'agent-dispatcher')
        .append('circle')
        .attr('r', COMPACT_R + 3)
        .attr('fill', 'none')
        .attr('stroke', colorsRef.current.openclawStroke)
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', '4,2')
        .attr('opacity', 0.8);

      // Agent-dispatcher ACP badge
      node.filter((d: any) => d.role === 'agent-dispatcher')
        .append('polygon')
        .attr('points', hexagonPoints(5))
        .attr('transform', `translate(${COMPACT_R - 1},${-COMPACT_R + 1})`)
        .attr('fill', colorsRef.current.openclawStroke)
        .attr('opacity', 0.9);

      // Standard nodes — skip portals
      node.filter((d: any) => d.role === 'standard' && !isPortalNode(d.id))
        .append('circle')
        .attr('r', COMPACT_R)
        .attr('fill', vizTheme.bg.cardIdle)
        .attr('stroke', (d: MachineNode) => DOMAINS[(d.domain ?? 'general')].color)
        .attr('stroke-width', 2);

      // Agent-dispatcher inner circle
      node.filter((d: any) => d.role === 'agent-dispatcher' && !isPortalNode(d.id))
        .append('circle')
        .attr('r', COMPACT_R)
        .attr('fill', 'rgba(255,107,53,0.08)')
        .attr('stroke', (d: MachineNode) => DOMAINS[(d.domain ?? 'general')].color)
        .attr('stroke-width', 2);

      stepTextRef.current     = null;
      mqttBadgeSelRef.current = null;
    } else {
      // ── Full mode: cards with name + mapping labels ───────────────────────

      // Portal nodes: hexagon with domain-colored inner ring + orange outer ring
      node.filter((d: any) => isPortalNode(d.id))
        .append('polygon')
        .attr('points', hexagonPoints(56))
        .attr('fill', (d: any) => {
          const meta = d.metadata as PortalNodeMetadata;
          return `${meta.domainColor}18`;
        })
        .attr('stroke', colorsRef.current.openclawStroke)
        .attr('stroke-width', 2)
        .attr('stroke-dasharray', '7,3');

      node.filter((d: any) => isPortalNode(d.id))
        .append('polygon')
        .attr('points', hexagonPoints(44))
        .attr('fill', 'none')
        .attr('stroke', (d: any) => (d.metadata as PortalNodeMetadata).domainColor)
        .attr('stroke-width', 2);

      node.filter((d: any) => isPortalNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', -16)
        .attr('font-size', '10px')
        .attr('font-weight', 700)
        .attr('fill', colorsRef.current.openclawStroke)
        .text((d: any) => `⬡ ${(d.metadata as PortalNodeMetadata).transportLabel}`);

      node.filter((d: any) => isPortalNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 0)
        .attr('font-size', '10px')
        .attr('fill', (d: any) => (d.metadata as PortalNodeMetadata).domainColor)
        .attr('font-weight', 600)
        .text((d: any) => (d.metadata as PortalNodeMetadata).domainLabel);

      node.filter((d: any) => isPortalNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 16)
        .attr('font-size', '9px')
        .attr('fill', vizTheme.text.secondary)
        .text((d: any) => {
          const m = d.metadata as PortalNodeMetadata;
          return `×${m.dispatcherCount} dispatch · ${m.buses.length} bus · ${m.semanticLanes.length} lane(s)`;
        });

      // Interconnect (mechanical bus): diamond card
      node.filter((d: any) => d.role === 'interconnect')
        .append('polygon')
        .attr('points', diamondPoints(100, 60))
        .attr('fill', 'rgba(96,180,248,0.08)')
        .attr('stroke', colorsRef.current.busStroke)
        .attr('stroke-width', 2.5);

      node.filter((d: any) => d.role === 'interconnect')
        .append('polygon')
        .attr('points', diamondPoints(88, 50))
        .attr('fill', 'none')
        .attr('stroke', colorsRef.current.busStroke)
        .attr('stroke-width', 1)
        .attr('opacity', 0.35);

      node.filter((d: any) => d.role === 'interconnect')
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', -10)
        .attr('font-size', '11px')
        .attr('font-weight', 700)
        .attr('fill', colorsRef.current.busStroke)
        .text((d: MachineNode) => d.name.length > 22 ? d.name.slice(0, 22) + '…' : d.name);

      node.filter((d: any) => d.role === 'interconnect')
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 8)
        .attr('font-size', '9px')
        .attr('fill', colorsRef.current.busStroke)
        .attr('letter-spacing', '0.5px')
        .text('MECHANICAL BUS');

      node.filter((d: any) => d.role === 'interconnect')
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 26)
        .attr('font-size', '10px')
        .attr('fill', vizTheme.accent.input)
        .text((d: MachineNode) => `In: [${d.inputMapping.offset}:${d.inputMapping.offset + d.inputMapping.length}]`);

      // Agent-dispatcher: standard rect + ACP ring + badge
      node.filter((d: any) => d.role === 'agent-dispatcher')
        .append('rect')
        .attr('width', 168)
        .attr('height', 108)
        .attr('x', -84)
        .attr('y', -54)
        .attr('rx', 10)
        .attr('fill', 'none')
        .attr('stroke', colorsRef.current.openclawStroke)
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', '5,3')
        .attr('opacity', 0.65);

      // Standard cards for non-virtual standard + agent-dispatcher nodes
      node.filter((d: any) => d.role !== 'interconnect' && d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append('rect')
        .attr('width', 160)
        .attr('height', 100)
        .attr('x', -80)
        .attr('y', -50)
        .attr('rx', 8)
        .attr('fill', vizTheme.bg.cardIdle)
        .attr('stroke', (d: MachineNode) =>
          d.role === 'agent-dispatcher'
            ? colorsRef.current.openclawStroke
            : DOMAINS[(d.domain ?? 'general')].color)
        .attr('stroke-width', 2.5);

      // ACP badge for agent-dispatchers
      node.filter((d: any) => d.role === 'agent-dispatcher')
        .append('polygon')
        .attr('points', hexagonPoints(10))
        .attr('transform', 'translate(70,-40)')
        .attr('fill', colorsRef.current.openclawStroke)
        .attr('opacity', 0.9);

      node.filter((d: any) => d.role === 'agent-dispatcher')
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('transform', 'translate(70,-40)')
        .attr('y', 4)
        .attr('font-size', '7px')
        .attr('font-weight', 700)
        .attr('fill', '#fff')
        .attr('pointer-events', 'none')
        .text('ACP');

      node.filter((d: any) => d.role !== 'interconnect' && d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', -20)
        .attr('font-size', '14px')
        .attr('font-weight', 'bold')
        .attr('fill', vizTheme.text.primary)
        .text((d: MachineNode) => d.name);

      node.filter((d: any) => d.role !== 'interconnect' && d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 0)
        .attr('font-size', '11px')
        .attr('fill', vizTheme.accent.input)
        .text((d: MachineNode) => `In: [${d.inputMapping.offset}:${d.inputMapping.offset + d.inputMapping.length}]`);

      node.filter((d: any) => d.role !== 'interconnect' && d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('y', 15)
        .attr('font-size', '11px')
        .attr('fill', vizTheme.accent.output)
        .text((d: MachineNode) => `Out: [${d.outputMapping.offset}:${d.outputMapping.offset + d.outputMapping.length}]`);

      const stepText = node
        .filter((d: any) => d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append<SVGTextElement>('text')
        .attr('text-anchor', 'middle')
        .attr('y', 35)
        .attr('font-size', '10px')
        .attr('fill', 'white');

      stepTextRef.current = stepText as any;

      // ── MQTT badge — upper-left of standard/dispatcher cards ─────────────
      // Created once; visibility is toggled by a separate effect when
      // mqttMachineIds changes so the badge tracks real-time MQTT source data.
      const mqttBadge = node
        .filter((d: any) => d.role !== 'interconnect' && d.role !== 'pe-source' && !isExternalInterconnectNode(d.id))
        .append<SVGGElement>('g')
        .attr('class', 'mqtt-badge')
        .attr('transform', 'translate(-78, -46)')
        .attr('display', 'none')
        .attr('pointer-events', 'none');

      mqttBadge.append('rect')
        .attr('width', 34)
        .attr('height', 13)
        .attr('rx', 4)
        .attr('fill', '#0284c7')
        .attr('opacity', 0.92);

      mqttBadge.append('text')
        .attr('text-anchor', 'middle')
        .attr('x', 17)
        .attr('y', 9.5)
        .attr('font-size', '7px')
        .attr('font-weight', 700)
        .attr('fill', '#fff')
        .text('MQTT');

      mqttBadgeSelRef.current = mqttBadge as any;
    }

    // ── Drag — pin on drop ────────────────────────────────────────────────
    let didDrag = false;

    const drag = d3.drag<SVGGElement, MachineNode & d3.SimulationNodeDatum>()
      .on('start', (event, d) => {
        didDrag = false;
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x ?? 0;
        d.fy = d.y ?? 0;
      })
      .on('drag', (event, d) => {
        didDrag = true;
        d.fx = event.x;
        d.fy = event.y;
      })
      .on('end', (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = d.x ?? d.fx;
        d.fy = d.y ?? d.fy;
        saveLayout(simNodes, layoutKey);
      });

    node.call(drag as any);

    // Double-click — navigate to that machine's interconnect view
    node.on('dblclick', (_event: any, d: any) => {
      if (isExternalInterconnectNode(d.id) || d.role === 'pe-source') return;
      loadMachineRef.current(d.id);
    });

    // ── Tooltip hover / click handlers ────────────────────────────────────
    node
      .on('mouseenter.tooltip', (event: MouseEvent, d: any) => {
        if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
        if (isPortalNode(d.id)) {
          tooltipTimerRef.current = setTimeout(() => {
            const meta = (portalMetadataByIdRef.current.get(d.id) ?? d.metadata) as PortalNodeMetadata;
            if (!meta) return;
            showPortalTooltipRef.current(meta, event.clientX, event.clientY);
          }, 180);
          return;
        }
        if (isA2AAgentNode(d.id)) {
          tooltipTimerRef.current = setTimeout(() => {
            const meta = (externalInterconnectsRef.current.a2aAgents.get(d.id) ?? d.metadata) as A2AAgentNodeMetadata;
            if (!meta) return;
            showA2ATooltipRef.current(meta, event.clientX, event.clientY);
          }, 180);
          return;
        }
        if (isMcpGatewayNode(d.id)) {
          tooltipTimerRef.current = setTimeout(() => {
            const meta = (externalInterconnectsRef.current.mcpGateway ?? d.metadata) as McpGatewayNodeMetadata;
            if (!meta) return;
            showMcpTooltipRef.current(meta, event.clientX, event.clientY);
          }, 180);
          return;
        }
        if (d.role === 'pe-source') return;
        tooltipTimerRef.current = setTimeout(() => {
          // The pointer, in viewport coordinates: SequenceTooltip places itself (#248).
          showTooltipRef.current(d.id, d.name, event.clientX, event.clientY);
        }, 180);
      })
      .on('mouseleave.tooltip', () => {
        if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = setTimeout(() => {
          setTooltip(prev => (prev?.pinned ? prev : null));
          setPortalTooltip(null);
          setA2ATooltip(null);
          setMcpTooltip(null);
        }, 220);
      })
      .on('click.tooltip', (_event: any, d: any) => {
        if (didDrag) return;
        if (isExternalInterconnectNode(d.id) || d.role === 'pe-source') return;
        setTooltip(prev => {
          if (!prev || prev.machineId !== d.id) return prev;
          return prev.pinned ? null : { ...prev, pinned: true };
        });
      });

    svg.on('click.tooltip', (event: any) => {
      if (!(event.target as Element).closest?.('g.node')) {
        setTooltip(prev => (prev?.pinned ? prev : null));
      }
    });

    // ── Simulation tick ────────────────────────────────────────────────────
    // CARD_PAD offsets arrow endpoints to the node edge (card or circle).
    const CARD_PAD = compact ? COMPACT_R + 8 : 84;
    // Auto-fit: on first load (no saved zoom) or container resize (#493), zoom
    // to show all nodes cleanly across the full panel width.
    const shouldAutoFit = !zoomTransformRef.current || resized;
    let autoFitDone = false;

    const applyFitToBounds = () => {
      if (simNodes.length === 0) return;
      const xs = simNodes.map(n => n.x ?? 0);
      const ys = simNodes.map(n => n.y ?? 0);
      const halfW = compact ? COMPACT_R : 80;
      const halfH = compact ? COMPACT_R : 50;
      const fitPad = 48;
      const minX = Math.min(...xs) - halfW - fitPad;
      const maxX = Math.max(...xs) + halfW + fitPad;
      const minY = Math.min(...ys) - halfH - fitPad;
      const maxY = Math.max(...ys) + halfH + fitPad;
      const graphW = Math.max(1, maxX - minX);
      const graphH = Math.max(1, maxY - minY);
      const s = Math.min(
        width  / graphW,
        height / graphH,
        compact ? 1.0 : 0.85,
      );
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const fitTx = width  / 2 - s * (margin.left + cx);
      const fitTy = height / 2 - s * (margin.top  + cy);
      svg.call(zoom.transform, d3.zoomIdentity.translate(fitTx, fitTy).scale(s));

      // Pin all nodes at their settled positions so the layout is preserved
      // across view switches (nodes load from savedLayout as fx/fy next mount).
      for (const n of simNodes) { n.fx = n.x ?? null; n.fy = n.y ?? null; }
      saveLayout(simNodes, layoutKey);

      // Persist zoom to store — survives unmount/remount across view switches.
      useVisualizerStore.getState().setGraphZoomState({ k: s, x: fitTx, y: fitTy });

      // Reveal the graph.
      setIsReady(true);
    };

    simulation.on('tick', () => {
      drawHulls();

      link.attr('d', (d: any) => {
        const sx = d.source.x ?? 0, sy = d.source.y ?? 0;
        const tx = d.target.x ?? 0, ty = d.target.y ?? 0;
        const dx = tx - sx, dy = ty - sy;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const pad = Math.min(CARD_PAD, dist * 0.4);
        const ux = dx / dist, uy = dy / dist;
        return `M${sx + ux * pad},${sy + uy * pad}L${tx - ux * pad},${ty - uy * pad}`;
      });

      linkLabels
        .attr('x', (d: any) => (d.source.x + d.target.x) / 2)
        .attr('y', (d: any) => (d.source.y + d.target.y) / 2);

      node.attr('transform', (d: any) => `translate(${d.x},${d.y})`);

      if (!autoFitDone && shouldAutoFit && (resized || simulation.alpha() < 0.05)) {
        autoFitDone = true;
        applyFitToBounds();
      }
    });

    // Apply current domain visibility to the freshly created elements so arcs
    // for unchecked domains don't flash visible until the filter effect re-runs.
    applyDomainFilter();
    // Apply any active graph filters immediately
    applyGraphFilter();

    return () => { simulation.stop(); };
    // layoutEpoch forces rebuild on user reset; themeId forces rebuild on theme change;
    // externalTopologyKey rebuilds only when A2A/MCP/OpenClaw node topology changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphData, dimensions, layoutEpoch, themeId, peSensorSources, externalTopologyKey]);

  // ── PE-source arc pulse (Manager#27 Phase 3) ──────────────────────────────
  // Flare feed-forward arcs whose stimulated elements are non-zero in the
  // current step's perceptual space — the observable trace of a source
  // (MQTT message, ACP completion, provider push) actually writing.
  useEffect(() => {
    const ps = currentStep?.perceptualSpace;
    if (!svgRef.current || !ps || ps.length === 0) return;
    const svg = d3.select(svgRef.current);
    const hotSources = new Set<string>();
    svg.selectAll<SVGPathElement, MachineEdge>('path.pe-source-edge')
      .each(function (d: MachineEdge) {
        const { offset, length } = d.targetRegion;
        let hot = false;
        const end = Math.min(offset + length, ps.length);
        for (let i = offset; i < end; i++) {
          if (ps[i] !== 0) { hot = true; break; }
        }
        if (!hot) return;
        hotSources.add(typeof d.source === 'string' ? d.source : (d.source as any).id);
        d3.select(this)
          .interrupt('pe-pulse')
          .transition('pe-pulse').duration(120)
          .attr('stroke-width', 4.5)
          .attr('opacity', 1)
          .transition().duration(480)
          .attr('stroke-width', 1.6)
          .attr('opacity', 0.7);
      });
    if (hotSources.size > 0) {
      svg.selectAll<SVGGElement, MachineNode>('g.node.pe-source')
        .filter((d: any) => hotSources.has(d.id))
        .select('rect')
        .interrupt('pe-pulse')
        .transition('pe-pulse').duration(120)
        .attr('stroke-width', 4)
        .transition().duration(480)
        .attr('stroke-width', 2);
    }
  }, [currentStep]);

  // ── State update effect — updates node and edge appearance on each step ──────
  // Does NOT touch the simulation or positions.
  useEffect(() => {
    const node     = nodeSelRef.current;
    const link     = linkSelRef.current;
    const stepText = stepTextRef.current;
    if (!node) return;

    // ── Edge highlighting — fired-source edges glow cyan ───────────────────
    if (link) {
      const firedIds = new Set(
        currentStep
          ? Object.entries(currentStep.machineResults ?? {})
              .filter(([, r]) => r.outputVector !== null && r.outputVector !== undefined)
              .map(([id]) => id)
          : [],
      );
      link
        .classed('active', (d: any) => firedIds.has(
          typeof d.source === 'object' ? d.source.id : d.source,
        ))
        .attr('marker-end', (d: any) => {
          if (d.isPeSourceEdge) return 'url(#mgv-arrow-pe)';
          if (d.isMcpEdge) return 'url(#mgv-arrow-mcp)';
          if (d.isA2AEdge) return 'url(#mgv-arrow-a2a)';
          if (d.isAcpEdge) return 'url(#mgv-arrow-acp)';
          if (d.isBusEdge) return 'url(#mgv-arrow-bus)';
          const srcId = typeof d.source === 'object' ? d.source.id : d.source;
          return firedIds.has(srcId) ? 'url(#mgv-arrow-active)' : 'url(#mgv-arrow)';
        });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodeShape: d3.Selection<any, MachineNode, SVGGElement, unknown> = compactModeRef.current
      ? node.filter((d: any) => d.role === 'standard').select<SVGCircleElement>('circle')
      : node.filter((d: any) => !isExternalInterconnectNode(d.id) && d.role !== 'interconnect' && d.role !== 'pe-source').select<SVGRectElement>('rect:last-of-type');
    nodeShape
      .attr('fill', (d: MachineNode) => {
        const state = getMachineColorState(currentStep?.machineResults?.[d.id]);
        if (state === 'fired')  return colorsRef.current.cardFiredFill;
        if (state === 'active') return themeTokens.bg.cardActive;
        return themeTokens.bg.cardIdle;
      })
      .attr('stroke', (d: MachineNode) => {
        const state = getMachineColorState(currentStep?.machineResults?.[d.id]);
        if (state === 'fired')  return colorsRef.current.cardFiredStroke;
        if (state === 'active') return themeTokens.accent.input;
        if ((d as any).role === 'agent-dispatcher') return colorsRef.current.openclawStroke;
        return DOMAINS[(d.domain ?? 'general')].color;
      })
      .attr('stroke-width', (d: MachineNode) => {
        const state = getMachineColorState(currentStep?.machineResults?.[d.id]);
        if (state !== 'idle') return 3;
        return compactModeRef.current ? 2 : 2.5;
      });

    if (stepText) {
      stepText.text((d: MachineNode) => {
        const result = currentStep?.machineResults?.[d.id];
        if (result?.outputVector) {
          return `Output: [${result.outputVector.join(', ')}]`;
        }
        return '';
      });
    }
  }, [currentStep]);

  // ── Domain visibility filter ────────────────────────────────────────────────
  useEffect(() => {
    applyDomainFilter();
  }, [selectedDomains, applyDomainFilter]);

  // ── Graph filter visibility ─────────────────────────────────────────────────
  useEffect(() => {
    applyGraphFilter();
  }, [graphFilters, applyGraphFilter]);

  // ── MQTT badge visibility ───────────────────────────────────────────────────
  // Show the "MQTT" badge on each card that has a known MQTT source binding.
  // Runs whenever the mqttMachineIds set changes (populated at mount from
  // /api/pe/mqtt/mappings, not on every filter toggle).
  useEffect(() => {
    const sel = mqttBadgeSelRef.current;
    if (!sel) return;
    const ids = graphFilters.mqttMachineIds;
    sel.attr('display', (d: MachineNode) => ids.has(d.id) ? null : 'none');
  }, [graphFilters.mqttMachineIds]);

  // Compose live per-step result for the hovered machine.  Walks
  // sequenceResults across all of this machine's CES sequences and
  // unions the activated and matched vector IDs so the tooltip graph
  // can highlight every node that participated in this step.  MUST sit
  // above any early returns below — Rules of Hooks require hook count
  // and order to stay stable across renders.
  const tooltipLive: TooltipLiveResult = useMemo(
    () => (tooltip ? stepToTooltipLive(currentStep, tooltip.machineId) : EMPTY_LIVE),
    [tooltip, currentStep],
  );

  // ── Render ─────────────────────────────────────────────────────────────────
  if (error) {
    return (
      <div className="machine-graph-view error">
        <div className="error-message">{error}</div>
      </div>
    );
  }

  if (!graphData) {
    return (
      <div className="machine-graph-view loading">
        <div>Loading machine graph...</div>
      </div>
    );
  }

  const domainCounts = DOMAIN_ORDER.reduce((acc, d) => {
    acc[d] = graphData.nodes.filter(n => classifyMachine(n).domain === d).length;
    return acc;
  }, {} as Record<DomainId, number>);

  // Compute active filter count and visible node count for status display
  const activeFilterCount = (
    (graphFilters.enabledNodeTypes.size < ALL_FILTER_NODE_TYPES.length ? 1 : 0) +
    (graphFilters.portalFocusActive ? 1 : 0) +
    (graphFilters.mqttFocusActive ? 1 : 0) +
    (graphFilters.selectedSemanticLanes.size > 0 ? 1 : 0)
  );
  const totalNodeCount = simNodesRef.current.length;
  const visibleNodeCount = activeFilterCount > 0
    ? composeFilters(simNodesRef.current as any[], simEdgesRef.current as any[], graphFilters).visibleNodeIds.size
    : totalNodeCount;

  const isCompact = graphData.nodes.length > COMPACT_MODE_THRESHOLD;

  const corpusLoaded    = graphData.nodes.length;
  const corpusTotal     = graphData.totalMachines ?? corpusLoaded;
  const corpusCovered   = corpusLoaded >= corpusTotal;
  const busNodeCount    = graphData.nodes.filter(n => getNodeRole(n) === 'interconnect').length;
  const dispatcherCount = graphData.nodes.filter(n => getNodeRole(n) === 'agent-dispatcher').length;
  const a2aAgentCount   = externalInterconnects.a2aAgents.size;
  const hasMcpGateway   = externalInterconnects.mcpGateway !== null;
  const portalLabel     = portalDisplayLabel(openClawEnabled);

  return (
    <div className="machine-graph-view" ref={containerRef}>
      <div className="machine-graph-svg-wrapper">

        <Graph3DToggle is3D={is3D} onToggle={() => setIs3D(v => !v)} />

        {is3D && (
          <Graph3DView
            mode="machines"
            onMachineHover={handle3DMachineHover}
            a2aStatus={a2aStatus}
            integrationsStatus={integrationsStatus}
            pendingAsksCount={pendingAsksCount}
          />
        )}

        {/* ── Corpus coverage chip — top-right corner ── */}
        {!is3D && (
          <div style={{
            position: 'absolute', top: 8, right: 52, zIndex: 10,
            display: 'flex', alignItems: 'center', gap: 6,
            background: 'rgba(4,10,20,0.82)', border: '1px solid #1e293b',
            borderRadius: 6, padding: '3px 10px', fontSize: 10,
            fontFamily: 'ui-monospace,monospace', pointerEvents: 'none',
          }}>
            <span style={{ color: vizTheme.text.secondary }}>Corpus</span>
            <span style={{
              color: corpusCovered ? vizTheme.status.activeStroke : vizTheme.status.processingStroke,
              fontWeight: 700,
            }}>
              {corpusLoaded}
            </span>
            {!corpusCovered && (
              <span style={{ color: vizTheme.text.muted }}>/ {corpusTotal}</span>
            )}
            <span style={{ color: vizTheme.text.muted }}>·</span>
            <span style={{ color: themeTokens.bus.interconnectStroke }}>{busNodeCount} bus</span>
            {dispatcherCount > 0 && (
              <>
                <span style={{ color: themeTokens.text.muted }}>·</span>
                <span style={{ color: themeTokens.openclaw.node }}>{dispatcherCount} {openClawEnabled ? 'ACP' : 'disp'}</span>
              </>
            )}
            {a2aAgentCount > 0 && (
              <>
                <span style={{ color: themeTokens.text.muted }}>·</span>
                <span style={{ color: themeTokens.a2a.node }}>{a2aAgentCount} A2A</span>
              </>
            )}
            {hasMcpGateway && (
              <>
                <span style={{ color: themeTokens.text.muted }}>·</span>
                <span style={{ color: themeTokens.mcp.node }}>MCP</span>
              </>
            )}
          </div>
        )}

        {/* ── Working overlay — shown while simulation settles ── */}
        {!is3D && !isReady && (
          <div className="mgv-working-overlay">
            <div className="mgv-working-inner">
              <div className="mgv-working-rings">
                <span /><span /><span />
              </div>
              <div className="mgv-working-label">Initializing Universe</div>
              <div className="mgv-working-sub">
                {graphData ? `${graphData.nodes.length} machines · ${busNodeCount} bus nodes · simulation settling…` : 'Loading machine graph…'}
              </div>
            </div>
          </div>
        )}

        {/* Floating left-side legend */}
        <div className={`vis-legend-panel${legendOpen ? ' open' : ''}`}>
          <button
            className="vis-legend-tab"
            data-testid="graph-legend-tab"
            onClick={() => setLegendOpen(o => !o)}
            title={legendOpen ? 'Hide legend' : 'Show legend'}
          >
            LEGEND
          </button>
          <div className="vis-legend-content">
            <div className="vis-legend-items">
              <div className="vis-legend-item">
                <span className="vis-legend-dot" style={{ background: themeTokens.card.firedFill, border: `1.5px solid ${themeTokens.card.firedStroke}` }} />
                <span>Output fired</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dot" style={{ background: themeTokens.bg.cardActive, border: `1.5px solid ${themeTokens.accent.input}` }} />
                <span>Event active</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dot" style={{ background: themeTokens.bg.cardIdle, border: `1px solid ${themeTokens.outline.idle}` }} />
                <span>Idle</span>
              </div>
              <div className="vis-legend-divider" />
              <div className="vis-legend-item">
                <span className="vis-legend-dash" />
                <span>Data flow</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dash" style={{ borderColor: themeTokens.bus.interconnectStroke, borderWidth: '2px' }} />
                <span style={{ color: themeTokens.bus.interconnectStroke }}>Mechanical bus flow</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dash" style={{ borderColor: themeTokens.openclaw.edge, borderStyle: 'dashed' }} />
                <span style={{ color: themeTokens.openclaw.node }}>ACP dispatch</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dash" style={{ borderColor: themeTokens.a2a.edge, borderStyle: 'dashed' }} />
                <span style={{ color: themeTokens.a2a.node }}>A2A dispatch</span>
              </div>
              <div className="vis-legend-item">
                <span className="vis-legend-dash" style={{ borderColor: themeTokens.mcp.edge, borderStyle: 'dotted' }} />
                <span style={{ color: themeTokens.mcp.node }}>MCP tool call</span>
              </div>
              <div className="vis-legend-divider" />
              <div className="vis-legend-item" style={{ fontSize: '10px', color: themeTokens.text.secondary, letterSpacing: '0.5px', fontWeight: 600, textTransform: 'uppercase' }}>
                Node Roles
              </div>
              <div className="vis-legend-item">
                <span style={{
                  display: 'inline-block', width: 12, height: 12, flexShrink: 0,
                  background: themeTokens.bus.interconnectFill, border: `1.5px solid ${themeTokens.bus.interconnectStroke}`,
                  clipPath: 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)',
                }} />
                <span style={{ color: themeTokens.bus.interconnectStroke }}>Interconnect (Mech. Bus) · {busNodeCount}</span>
              </div>
              <div className="vis-legend-item">
                <span style={{
                  display: 'inline-block', width: 12, height: 12, flexShrink: 0, borderRadius: '50%',
                  background: themeTokens.openclaw.fill, border: `1.5px dashed ${themeTokens.openclaw.edge}`,
                }} />
                <span style={{ color: themeTokens.openclaw.node }}>Agent Dispatcher · {dispatcherCount}</span>
              </div>
              {dispatcherCount > 0 && (
                <div className="vis-legend-item">
                  <span style={{
                    display: 'inline-block', width: 12, height: 12, flexShrink: 0,
                    background: themeTokens.openclaw.fill, border: `1.5px dashed ${themeTokens.openclaw.edge}`,
                    clipPath: 'polygon(50% 0%, 93% 25%, 93% 75%, 50% 100%, 7% 75%, 7% 25%)',
                  }} />
                  <span style={{ color: themeTokens.openclaw.node }}>{portalLabel}</span>
                </div>
              )}
              {a2aAgentCount > 0 && (
                <div className="vis-legend-item">
                  <span style={{
                    display: 'inline-block', width: 12, height: 12, flexShrink: 0, borderRadius: 3,
                    background: themeTokens.a2a.fill, border: `1.5px solid ${themeTokens.a2a.node}`,
                  }} />
                  <span style={{ color: themeTokens.a2a.node }}>A2A Agent · {a2aAgentCount}</span>
                </div>
              )}
              {hasMcpGateway && (
                <div className="vis-legend-item">
                  <span style={{
                    display: 'inline-block', width: 12, height: 12, flexShrink: 0,
                    background: themeTokens.mcp.fill, border: `1.5px solid ${themeTokens.mcp.node}`,
                    clipPath: 'polygon(30% 0%, 70% 0%, 100% 30%, 100% 70%, 70% 100%, 30% 100%, 0% 70%, 0% 30%)',
                  }} />
                  <span style={{ color: themeTokens.mcp.node }}>MCP Gateway</span>
                </div>
              )}
              {/* ── Filter panel (node-type chips, focus views, semantic lanes, reset) ── */}
              <GraphFilterPanel
                availableSemanticLanes={availableSemanticLanes}
                visibleNodeCount={visibleNodeCount}
                totalNodeCount={totalNodeCount}
              />

              <div className="vis-legend-divider" />
              <div className="vis-legend-domain-header">
                <span style={{ fontSize: '10px', color: vizTheme.text.secondary, textTransform: 'uppercase', letterSpacing: 1 }}>Domains</span>
                <button
                  className="vis-legend-domain-toggle"
                  onClick={() => setAllDomains(selectedDomains.length < DOMAIN_ORDER.filter(d => domainCounts[d] > 0).length)}
                  title={selectedDomains.length < DOMAIN_ORDER.filter(d => domainCounts[d] > 0).length ? 'Show all' : 'Hide all'}
                >
                  {selectedDomains.length < DOMAIN_ORDER.filter(d => domainCounts[d] > 0).length ? 'All' : 'None'}
                </button>
              </div>
              {DOMAIN_ORDER.filter(d => domainCounts[d] > 0).map(d => (
                <label key={d} className="vis-legend-domain-row">
                  <input
                    type="checkbox"
                    className="vis-legend-domain-cb"
                    checked={selectedDomains.includes(d)}
                    onChange={() => toggleDomain(d)}
                  />
                  <span className="vis-legend-dot" style={{ background: DOMAINS[d].color, flexShrink: 0 }} />
                  <span style={{ flex: 1, fontSize: '11px' }}>{DOMAINS[d].label}</span>
                  <span style={{ color: DOMAINS[d].color, fontWeight: 700, fontSize: '10px' }}>
                    {domainCounts[d]}
                  </span>
                </label>
              ))}
              <div className="vis-legend-divider" />
              <div className="vis-legend-item" style={{ color: vizTheme.text.secondary, fontSize: '10px' }}>
                Scroll to zoom · Drag to pan
              </div>
              <div className="vis-legend-item" style={{ color: vizTheme.text.secondary, fontSize: '10px' }}>
                Drag node to pin · Dbl-click to open
              </div>
              <div className="vis-legend-item" style={{ color: vizTheme.text.secondary, fontSize: '10px' }}>
                Hover for sequences · Click to pin tooltip
              </div>
              {isCompact && (
                <>
                  <div className="vis-legend-divider" />
                  <div className="vis-legend-item" style={{ color: vizTheme.accent.input, fontSize: '10px' }}>
                    ⬤ Compact ({graphData.nodes.length} nodes)
                  </div>
                </>
              )}
              <div className="vis-legend-divider" />
              <button
                className="vis-reset-layout-btn"
                onClick={handleResetLayout}
                title="Clear pinned positions and let force layout run freely"
              >
                ⊹ Reset Layout
              </button>
            </div>
          </div>
        </div>

        <svg ref={svgRef} className="machine-graph-svg" data-testid="machine-graph" style={{ opacity: isReady && !is3D ? 1 : 0, transition: 'opacity 0.4s ease', display: is3D ? 'none' : undefined }}></svg>

        {/* Not gated on `!is3D` (#90). The panel was rendered only in 2D, so
            wiring onMachineHover was necessary but not sufficient: the hover
            fired, the state updated, and nothing appeared. The 2D SVG is hidden
            above via `display`, not by unmounting this. */}
        {tooltip && (
          <SequenceTooltip
            tooltip={tooltip}
            live={tooltipLive}
            onMouseEnter={() => {
              if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
            }}
            onMouseLeave={() => {
              tooltipTimerRef.current = setTimeout(
                () => setTooltip(prev => (prev?.pinned ? prev : null)),
                220,
              );
            }}
            onPin={() => setTooltip(prev => prev ? { ...prev, pinned: !prev.pinned } : null)}
            onClose={() => setTooltip(null)}
          />
        )}

        {/* Not gated on `!is3D` (#488): 3D portal hover shares this panel with 2D. */}
        {portalTooltip && (
          <FloatingTooltip
            anchor={{ x: portalTooltip.x, y: portalTooltip.y }}
            className="portal-tooltip"
            style={{
              zIndex:      120,   // on <body> now, level with the sequence tooltip
              background:  'rgba(4,10,20,0.96)',
              border:      `1px solid ${portalTooltip.domainColor}`,
              borderRadius: 8,
              padding:     '10px 14px',
              minWidth:    'min(260px, calc(100vw - 16px))',
              maxWidth:    'min(380px, calc(100vw - 16px))',
              maxHeight:   'calc(100vh - 16px)',
              overflow:    'hidden',
              boxSizing:   'border-box',
              boxShadow:   '0 4px 24px rgba(0,0,0,0.6)',
              pointerEvents: 'none',
              fontFamily:  'ui-monospace,monospace',
              fontSize:    11,
            }}
          >
            {/* Header */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{
                color: '#ff6b35', fontSize: 14, fontWeight: 700,
              }}>⬡</span>
              <span style={{ color: '#ff6b35', fontWeight: 700, fontSize: 12 }}>
                {portalTooltip.transportLabel}
              </span>
              <span style={{ color: portalTooltip.domainColor, fontWeight: 600, fontSize: 11 }}>
                · {portalTooltip.domainLabel}
              </span>
            </div>

            {/* Dispatchers */}
            <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 4 }}>
              ACP Dispatchers ({portalTooltip.dispatchers.length})
            </div>
            {portalTooltip.dispatchers.map(d => (
              <div key={d.id} style={{ color: '#ff6b35', marginLeft: 8, marginBottom: 2, fontSize: 10 }}>
                ↯ {d.name}
              </div>
            ))}

            {/* Mechanical buses */}
            {portalTooltip.buses.length > 0 && (
              <>
                <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: 8, marginBottom: 4 }}>
                  Mechanical Buses ({portalTooltip.buses.length})
                </div>
                {portalTooltip.buses.map(b => (
                  <div key={b.id} style={{ color: '#60b4f8', marginLeft: 8, marginBottom: 2, fontSize: 10 }}>
                    ◈ {b.name}
                    <span style={{ color: '#3d5a72', marginLeft: 6 }}>
                      in{b.psIn} out{b.psOut}
                    </span>
                  </div>
                ))}
              </>
            )}

            {/* Semantic lanes */}
            {portalTooltip.semanticLanes.length > 0 && (
              <>
                <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: 8, marginBottom: 4 }}>
                  Semantic Lanes ({portalTooltip.semanticLanes.length})
                </div>
                {portalTooltip.semanticLanes.map((l, i) => (
                  <div key={i} style={{ color: '#9b6dff', marginLeft: 8, marginBottom: 2, fontSize: 10 }}>
                    ⟿ {DOMAINS[l.fromDomain as DomainId]?.label ?? l.fromDomain}
                    {' → '}
                    {DOMAINS[l.toDomain as DomainId]?.label ?? l.toDomain}
                  </div>
                ))}
              </>
            )}

            {/* ACP completion region */}
            <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid #1a3352', color: '#3d5a72', fontSize: 10 }}>
              Completions return to {portalTooltip.acpPsRegion}
            </div>
          </FloatingTooltip>
        )}

        {/* Shared 2D/3D A2A Agent tooltip (#489) */}
        {a2aTooltip && (
          <FloatingTooltip
            anchor={{ x: a2aTooltip.x, y: a2aTooltip.y }}
            className="a2a-tooltip"
            style={{
              zIndex:      120,
              background:  'rgba(4,10,20,0.96)',
              border:      `1px solid ${themeTokens.a2a.node}`,
              borderRadius: 8,
              padding:     '10px 14px',
              minWidth:    'min(260px, calc(100vw - 16px))',
              maxWidth:    'min(380px, calc(100vw - 16px))',
              maxHeight:   'calc(100vh - 16px)',
              overflow:    'hidden',
              boxSizing:   'border-box',
              boxShadow:   '0 4px 24px rgba(0,0,0,0.6)',
              pointerEvents: 'none',
              fontFamily:  'ui-monospace,monospace',
              fontSize:    11,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ color: themeTokens.a2a.node, fontSize: 14, fontWeight: 700 }}>◈</span>
              <span style={{ color: themeTokens.a2a.node, fontWeight: 700, fontSize: 12 }}>
                A2A Agent
              </span>
              <span style={{ color: '#e2e8f0', fontWeight: 600, fontSize: 11 }}>
                · {a2aTooltip.meta.agentName}
              </span>
            </div>

            <div style={{ color: '#94a3b8', fontSize: 10, marginBottom: 6 }}>
              Participation:{' '}
              <span style={{ color: a2aTooltip.meta.participation === 'active' ? '#22c55e' : '#eab308', fontWeight: 700 }}>
                {a2aTooltip.meta.participation}
              </span>
              {' · '}Sessions: <span style={{ color: '#e2e8f0' }}>{a2aTooltip.meta.openSessions}</span>
              {' · '}Pending Asks:{' '}
              <span style={{ color: a2aTooltip.meta.pendingAsksCount > 0 ? '#f59e0b' : '#94a3b8', fontWeight: 700 }}>
                {a2aTooltip.meta.pendingAsksCount}
              </span>
            </div>

            <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 4 }}>
              Telemetry
            </div>
            <div style={{ color: '#cbd5e1', marginLeft: 8, marginBottom: 6, fontSize: 10, lineHeight: 1.5 }}>
              Dispatches: {a2aTooltip.meta.telemetry.dispatchesTotal}
              {' '}(ok {a2aTooltip.meta.telemetry.dispatchesDelivered} · parked {a2aTooltip.meta.telemetry.dispatchesParked} · fail {a2aTooltip.meta.telemetry.dispatchesFailed})
              <br />
              Ingress: {a2aTooltip.meta.telemetry.ingressCommitted}/{a2aTooltip.meta.telemetry.ingressTotal} committed
              {' · '}MCP calls: {a2aTooltip.meta.telemetry.mcpCallsTotal}
            </div>

            {a2aTooltip.meta.linkedDispatchers.length > 0 && (
              <>
                <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 4 }}>
                  Linked Dispatchers ({a2aTooltip.meta.linkedDispatchers.length})
                </div>
                {a2aTooltip.meta.linkedDispatchers.slice(0, 6).map(d => (
                  <div key={d.id} style={{ color: themeTokens.a2a.node, marginLeft: 8, marginBottom: 2, fontSize: 10 }}>
                    ↯ {d.name}
                  </div>
                ))}
                {a2aTooltip.meta.linkedDispatchers.length > 6 && (
                  <div style={{ color: '#64748b', marginLeft: 8, fontSize: 10 }}>
                    +{a2aTooltip.meta.linkedDispatchers.length - 6} more
                  </div>
                )}
              </>
            )}

            <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid #1a3352', color: '#64748b', fontSize: 10 }}>
              A2A {a2aTooltip.meta.a2aVersion ?? '—'} · ACS {a2aTooltip.meta.acsVersion ?? '—'}
              {a2aTooltip.meta.tlsProfile ? ` · ${a2aTooltip.meta.tlsProfile}` : ''}
              {a2aTooltip.meta.policyDigest ? ` · policy ${a2aTooltip.meta.policyDigest.slice(0, 12)}` : ''}
            </div>
          </FloatingTooltip>
        )}

        {/* Shared 2D/3D MCP Gateway tooltip (#489) */}
        {mcpTooltip && (
          <FloatingTooltip
            anchor={{ x: mcpTooltip.x, y: mcpTooltip.y }}
            className="mcp-tooltip"
            style={{
              zIndex:      120,
              background:  'rgba(4,10,20,0.96)',
              border:      `1px solid ${themeTokens.mcp.node}`,
              borderRadius: 8,
              padding:     '10px 14px',
              minWidth:    'min(260px, calc(100vw - 16px))',
              maxWidth:    'min(380px, calc(100vw - 16px))',
              maxHeight:   'calc(100vh - 16px)',
              overflow:    'hidden',
              boxSizing:   'border-box',
              boxShadow:   '0 4px 24px rgba(0,0,0,0.6)',
              pointerEvents: 'none',
              fontFamily:  'ui-monospace,monospace',
              fontSize:    11,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ color: themeTokens.mcp.node, fontSize: 14, fontWeight: 700 }}>⯃</span>
              <span style={{ color: themeTokens.mcp.node, fontWeight: 700, fontSize: 12 }}>
                {mcpTooltip.meta.label}
              </span>
            </div>

            <div style={{ color: '#94a3b8', fontSize: 10, marginBottom: 6, lineHeight: 1.5 }}>
              Transport: <span style={{ color: '#e2e8f0' }}>{mcpTooltip.meta.transport}</span>
              <br />
              ACS Wrapped:{' '}
              <span style={{ color: mcpTooltip.meta.mcpWrapped ? '#22c55e' : '#eab308', fontWeight: 700 }}>
                {mcpTooltip.meta.mcpWrapped ? 'yes' : 'no'}
              </span>
              {' · '}Integration:{' '}
              <span style={{ color: mcpTooltip.meta.integrationEnabled ? '#22c55e' : '#94a3b8' }}>
                {mcpTooltip.meta.integrationEnabled
                  ? (mcpTooltip.meta.integrationConnected ? 'connected' : 'enabled')
                  : 'off'}
              </span>
              <br />
              MCP Calls: <span style={{ color: '#e2e8f0', fontWeight: 700 }}>{mcpTooltip.meta.mcpCallsTotal}</span>
            </div>

            {mcpTooltip.meta.linkedAgents.length > 0 && (
              <>
                <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 4 }}>
                  Linked A2A Agents ({mcpTooltip.meta.linkedAgents.length})
                </div>
                {mcpTooltip.meta.linkedAgents.map(a => (
                  <div key={a} style={{ color: themeTokens.a2a.node, marginLeft: 8, marginBottom: 2, fontSize: 10 }}>
                    ◈ {a}
                  </div>
                ))}
              </>
            )}

            {mcpTooltip.meta.allowedTools.length > 0 && (
              <>
                <div style={{ color: '#7a9ab8', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: 6, marginBottom: 4 }}>
                  Allowed Tools ({mcpTooltip.meta.allowedTools.length})
                </div>
                <div style={{ color: themeTokens.mcp.node, marginLeft: 8, fontSize: 10 }}>
                  {mcpTooltip.meta.allowedTools.slice(0, 8).join(', ')}
                  {mcpTooltip.meta.allowedTools.length > 8 ? ` +${mcpTooltip.meta.allowedTools.length - 8}` : ''}
                </div>
              </>
            )}
          </FloatingTooltip>
        )}
      </div>
    </div>
  );
};
