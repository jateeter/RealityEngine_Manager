import { boundFetch } from '../windowBinding';
/**
 * MachineSequenceTooltip — shared per-machine CES (Critical Event Sequence)
 * tooltip subsystem.
 *
 * Extracted verbatim from MachineGraphView so that every graph view can
 * present the exact same interactive sequence graph on hover/click.
 * Contains: the embedded force-directed sequence graph (TooltipSeqGraph), the
 * per-node Event-Vector overlay (NodeEventTip), the live input/output vector
 * strips (drawVectorStrip), and the pin-able panel chrome (SequenceTooltip).
 */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { FloatingTooltip } from './FloatingTooltip';
import './MachineGraphView.css';

// ---------------------------------------------------------------------------
// Sequence tooltip — types, layout helpers, and sub-components
// ---------------------------------------------------------------------------

interface TooltipVectorElement {
  value: number;
  comparatorType: string;
  threshold?: number;
}

interface TooltipSeqNode {
  id: string;
  label: string;
  isInitial: boolean;
  hasOutput: boolean;
  elements: TooltipVectorElement[];
}

interface TooltipSeq {
  sequenceId: string;
  name: string;
  nodes: TooltipSeqNode[];
  edges: Array<{ source: string; target: string }>;
}

interface TooltipMachineData {
  id: string;
  name: string;
  description: string;
  sequences: TooltipSeq[];
  /**
   * Why there is nothing to draw, when the export failed (#250). Set, the panel
   * says so instead of rendering an empty CES graph, which is indistinguishable
   * from a machine with no sequences. Never cached.
   */
  error?: string;
}

// ── Export → CES graph data (#250) ────────────────────────────────────────────
// One mapping from `GET /api/machines/:id/export` to the CES graph, used by every
// view that opens the sequence tooltip. It was copied into four views; a fix to
// how arcs are read had to land four times, and the copies differed in how they
// failed (an empty graph in three, an endless "Loading…" in the fourth).

/** The CES graph data in one export response. Arcs are each event's `nextEventIds`. */
function exportToTooltipData(json: any, id: string, fallbackName: string): TooltipMachineData {
  const m = json?.machine ?? json ?? {};
  return {
    id,
    name:        m.name        ?? fallbackName,
    description: m.description ?? '',
    sequences: (Array.isArray(m.sequences) ? m.sequences : []).map((seq: any): TooltipSeq => {
      const events: any[] = Array.isArray(seq.events) ? seq.events : [];
      const nodes: TooltipSeqNode[] = events.map((v: any) => ({
        id:        v.id,
        label:     v.metadata?.name ?? String(v.id).slice(-6),
        isInitial: v.isInitial ?? false,
        hasOutput: (v.outputEvents?.length ?? 0) > 0,
        elements:  Array.isArray(v.elements) ? (v.elements as TooltipVectorElement[]) : [],
      }));
      const edges: Array<{ source: string; target: string }> = [];
      for (const v of events) {
        for (const nid of (v.nextEventIds ?? [])) edges.push({ source: v.id, target: nid });
      }
      return { sequenceId: seq.id, name: seq.name, nodes, edges };
    }),
  };
}

/**
 * Fetch and map one machine's CES graph from the active engine. Resolves with
 * `error` set rather than rejecting, so every caller shows the failure the same
 * way. An id another engine minted is the common case: the localAI machines get
 * a different id on each engine, and the active one answers "Machine not found".
 */
async function fetchTooltipMachineData(id: string, fallbackName: string): Promise<TooltipMachineData> {
  const failed = (error: string): TooltipMachineData =>
    ({ id, name: fallbackName, description: '', sequences: [], error });
  try {
    const res = await boundFetch(`/api/machines/${encodeURIComponent(id)}/export`);
    let json: any = null;
    try { json = await res.json(); } catch { /* fall through to the status */ }
    if (!res.ok || (json && typeof json.error === 'string' && !json.machine && !json.sequences)) {
      const why = (json && typeof json.error === 'string') ? json.error : `HTTP ${res.status}`;
      return failed(`The active engine could not export this machine: ${why}`);
    }
    return exportToTooltipData(json, id, fallbackName);
  } catch (e: any) {
    return failed(`Could not reach the engine: ${e?.message ?? String(e)}`);
  }
}

interface TooltipState {
  machineId: string;
  name: string;
  /** The pointer that opened the panel, in viewport coordinates (#248). */
  x: number;
  y: number;
  pinned: boolean;
  data: TooltipMachineData | null;
}

// ── TooltipSeqGraph ───────────────────────────────────────────────────────────
// Force-directed sequence graph embedded in the machine tooltip.
// Visual language matches CriticalEventGraphView (same colors, drag/zoom/hover).
//
// Animation: when the engine steps and one of THIS machine's CES vectors
// activates, the corresponding node pulses cyan and any edge whose target
// just activated flashes — giving an operator a moving picture of CES
// transitions instead of a static topology snapshot.

const TT_NODE_R     = 11;
const TT_C_INITIAL  = '#3b82f6';
const TT_C_TERMINAL = '#111827';
const TT_C_DEFAULT  = '#64748b';
const TT_C_FIRED    = '#f59e0b';
// Paint the panel's own theme supplies (#253). The arcs were '#e2e8f0', which is
// the Light theme's panel ground `--re-bg-3` exactly: every arc and arrowhead was
// drawn, at 1.00:1, and invisible under Light and under System in light mode. A
// hard-coded colour is right for one panel at most; these follow the theme, and
// because they are CSS variables set through `style` (a presentation attribute
// does not resolve var()), a theme switch repaints an open tooltip by itself.
// `--re-text-1` holds 6:1 or better against `--re-bg-3` in every theme; the
// fallbacks are the Dark values, for a host with no theme applied.
const TT_EDGE_CLR   = 'var(--re-text-1, #cbd5e1)';
const TT_LABEL_CLR  = 'var(--re-text-1, #cbd5e1)';
const TT_TEXT_CLR   = 'var(--re-text-0, #e2e8f0)';
// Base edge opacity, carried on `stroke-opacity`. Hover emphasis is applied on
// the *separate* `style.opacity` channel, which multiplies with this one — so
// the mouseout reset below must be 1, never this value. See the mouseout
// handler for the defect that rule exists to prevent (#89).
const TT_EDGE_OP    = 0.85;
const TT_EDGE_W     = 1.8;
const TT_EDGE_OP_DIM = 0.06;   // non-incident edges while a node is hovered
const TT_C_ACTIVE   = 'var(--re-cyan, #06b6d4)';  // pulse color for activated vectors
const TT_C_MATCHED  = '#fbbf24';  // ring for matched-but-not-fired vectors

// Live per-step state for the hovered machine — drives node pulses,
// edge flashes, and the input/output vector strips at the top and
// bottom of the tooltip SVG.  Every field is optional so the tooltip
// renders cleanly before the first WebSocket step arrives.
interface TooltipLiveResult {
  stepNumber?:   number;
  inputEvent?:  number[];
  outputVector?: number[] | null;
  inputRegion?:  { offset: number; length: number };
  outputRegion?: { offset: number; length: number } | null;
  activatedIds:  Set<string>;
  matchedIds:    Set<string>;
  hasOutput:     boolean;
  /**
   * False when a step arrived but carried no per-sequence activity for this
   * machine (#250). Empty sets then mean "the engine did not say", not "nothing
   * is active", and the panel says which. Undefined before any step.
   */
  activityReported?: boolean;
}

const EMPTY_LIVE: TooltipLiveResult = {
  activatedIds: new Set(),
  matchedIds:   new Set(),
  hasOutput:    false,
};

/**
 * One step's activity for one machine's CES graph (#250): the union of every
 * sequence's `activatedEvents` and `matchedEvents` under
 * `machineResults[id].transitionResult.sequenceResults`. Tolerates a step with no
 * `machineResults` — C++ streams the step as its caller shaped it, and a caller
 * may decline them — instead of throwing during render.
 */
function stepToTooltipLive(step: any, machineId: string): TooltipLiveResult {
  if (!step) return EMPTY_LIVE;
  const r = step.machineResults?.[machineId];
  const seqResults = r?.transitionResult?.sequenceResults;
  const activated = new Set<string>();
  const matched   = new Set<string>();
  if (seqResults && typeof seqResults === 'object') {
    for (const sr of Object.values(seqResults) as any[]) {
      for (const id of (sr?.activatedEvents ?? [])) activated.add(id);
      for (const id of (sr?.matchedEvents ?? [])) matched.add(id);
    }
  }
  return {
    stepNumber:   step.stepNumber,
    inputEvent:   r?.inputEvent,
    outputVector: r?.outputVector,
    inputRegion:  r?.inputRegion,
    outputRegion: r?.outputRegion,
    activatedIds: activated,
    matchedIds:   matched,
    hasOutput:    !!r?.outputVector,
    activityReported: !!seqResults,
  };
}

interface TTNode extends d3.SimulationNodeDatum {
  id:        string;
  label:     string;
  isInitial: boolean;
  hasOutput: boolean;
  elements:  TooltipVectorElement[];
  cx:        number;
  cy:        number;
}
interface TTLink extends d3.SimulationLinkDatum<TTNode> {
  source: string | TTNode;
  target: string | TTNode;
}

const ttFill    = (n: TTNode) => n.hasOutput ? TT_C_TERMINAL : n.isInitial ? TT_C_INITIAL : TT_C_DEFAULT;
const ttStroke  = (n: TTNode) => n.hasOutput ? TT_C_FIRED    : n.isInitial ? '#2563eb'    : '#475569';
const ttStrokeW = (n: TTNode) => n.hasOutput ? 3 : 2;

// Strip geometry — reserved at the top and bottom of the tooltip SVG
// for live input/output vector display.  The graph zoom only affects
// the middle area so the strips stay legible at all zoom levels.
const TT_STRIP_TOP_H = 30;
const TT_STRIP_BOT_H = 30;

interface NodeTipState {
  node: TTNode;
  x: number;
  y: number;
  isActive: boolean;
}

const TooltipSeqGraph: React.FC<{ sequences: TooltipSeq[]; live: TooltipLiveResult }> = ({ sequences, live }) => {
  const svgRef       = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Marker ids are document-global. Two graphs open at once (a pinned panel and
  // a hover panel) shared `tt-arrowhead`, so one graph's arcs resolved the other's
  // marker. useId's ':' is not valid in url(#…), hence the rewrite.
  const markerBase   = `tt-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const markerRef    = useRef({ idle: `url(#${markerBase})`, active: `url(#${markerBase}-active)` });
  const simRef       = useRef<d3.Simulation<TTNode, TTLink> | null>(null);
  // Persisted selections so the live-update effect can recolour and
  // pulse nodes/edges without forcing a full simulation rebuild.
  const nodeSelRef   = useRef<d3.Selection<SVGCircleElement, TTNode, SVGGElement, unknown> | null>(null);
  const linkSelRef   = useRef<d3.Selection<SVGLineElement, TTLink, SVGGElement, unknown> | null>(null);

  // Per-node hover tooltip (Event Vector + active/inactive). Read by the d3
  // hover handlers via liveRef so they don't have to be re-bound on every step.
  const [nodeTip, setNodeTip] = useState<NodeTipState | null>(null);
  const liveRef = useRef<TooltipLiveResult>(live);
  useEffect(() => { liveRef.current = live; }, [live]);

  // ── Build / rebuild the graph (only when the sequence topology changes) ──
  useEffect(() => {
    simRef.current?.stop();
    if (!svgRef.current || !containerRef.current || !sequences.length) return;

    const W  = containerRef.current.clientWidth  || 380;
    const H  = containerRef.current.clientHeight || 300;
    const GH = Math.max(140, H - TT_STRIP_TOP_H - TT_STRIP_BOT_H);

    // Build graph data
    const nodeMap = new Map<string, TTNode>();
    const links: TTLink[] = [];

    sequences.forEach((seq, si) => {
      const angle = sequences.length > 1
        ? (si / sequences.length) * 2 * Math.PI - Math.PI / 2
        : 0;
      const r  = Math.min(W, GH) * 0.28;
      const cx = sequences.length > 1 ? W  / 2 + r * Math.cos(angle) : W  / 2;
      const cy = sequences.length > 1 ? GH / 2 + r * Math.sin(angle) : GH / 2;

      for (const n of seq.nodes) {
        if (!nodeMap.has(n.id)) {
          nodeMap.set(n.id, {
            id: n.id, label: n.label,
            isInitial: n.isInitial, hasOutput: n.hasOutput,
            elements: n.elements ?? [],
            cx, cy,
          });
        }
      }
      for (const e of seq.edges) links.push({ source: e.source, target: e.target });
    });

    const nodes = Array.from(nodeMap.values());

    // Pre-position nodes near their cluster center so the initial layout is clean
    nodes.forEach(n => {
      n.x = n.cx + (Math.random() - 0.5) * 40;
      n.y = n.cy + (Math.random() - 0.5) * 40;
    });

    // SVG setup
    const svg = d3.select(svgRef.current);
    svg.selectAll('*').remove();
    svg.attr('width', W).attr('height', H);

    const defs = svg.append('defs');
    defs.append('marker')
      .attr('id', markerBase)
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', TT_NODE_R + 10)
      .attr('refY', 0)
      .attr('markerWidth', 7)
      .attr('markerHeight', 7)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-5L10,0L0,5')
      .style('fill', TT_EDGE_CLR);
    defs.append('marker')
      .attr('id', `${markerBase}-active`)
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', TT_NODE_R + 10)
      .attr('refY', 0)
      .attr('markerWidth', 8)
      .attr('markerHeight', 8)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-5L10,0L0,5')
      .style('fill', TT_C_ACTIVE);

    // Strip groups — outside the zoomable graph group so they stay fixed.
    // Painted by drawVectorStrip() in the live-update effect below.
    svg.append('g')
      .attr('class', 'tt-strip-input')
      .attr('transform', 'translate(0,0)');
    svg.append('g')
      .attr('class', 'tt-strip-output')
      .attr('transform', `translate(0,${H - TT_STRIP_BOT_H})`);

    // Zoomable graph group, offset down past the top strip.
    const baseTransform = `translate(0,${TT_STRIP_TOP_H})`;
    const g = svg.append('g').attr('class', 'tt-graph').attr('transform', baseTransform);

    // Zoom / pan — strip clicks shouldn't pan the graph.
    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.2, 5])
      .filter(event => {
        const t = event.target as Element | null;
        if (t?.closest?.('.tt-strip-input') || t?.closest?.('.tt-strip-output')) return false;
        return true;
      })
      .on('zoom', event => g.attr('transform', `${baseTransform} ${event.transform.toString()}`));
    svg.call(zoom);

    // Edges
    const link = g.append('g')
      .selectAll<SVGLineElement, TTLink>('line')
      .data(links)
      .join('line')
      .attr('class', 'tt-edge')
      .style('stroke', TT_EDGE_CLR)
      .attr('stroke-width', TT_EDGE_W)
      .attr('stroke-opacity', TT_EDGE_OP)
      .attr('marker-end', markerRef.current.idle);
    linkSelRef.current = link;

    // Nodes
    const node = g.append('g')
      .selectAll<SVGCircleElement, TTNode>('circle')
      .data(nodes)
      .join('circle')
      .attr('r', TT_NODE_R)
      .attr('fill',         d => ttFill(d))
      .style('stroke',      d => ttStroke(d))
      .attr('stroke-width', d => ttStrokeW(d))
      .style('cursor', 'grab');
    nodeSelRef.current = node;

    // Labels
    const label = g.append('g')
      .selectAll<SVGTextElement, TTNode>('text')
      .data(nodes)
      .join('text')
      .text(d => d.label)
      .attr('font-size', 9)
      .style('fill', TT_LABEL_CLR)
      .attr('dx', TT_NODE_R + 3)
      .attr('dy', 3)
      .style('pointer-events', 'none');

    // An empty edge set is usually *correct* — 83% of sequences in the corpus
    // hold exactly one event, and a single-event sequence has no transitions to
    // draw. But rendering nothing makes "this sequence has no transitions"
    // indistinguishable from "the tooltip failed to draw them", which is half of
    // what #89 reported. Name which case it is.
    //
    // The two cases are not the same finding. Single-event sequences are the
    // shape of the corpus; a sequence carrying several events and declaring no
    // `nextEventIds` between them is a statement about that machine's data, so
    // it is called out separately rather than folded into the benign message.
    if (links.length === 0) {
      const disconnected = sequences.filter(q => q.nodes.length > 1).length;
      svg.append('text')
        .attr('class', 'tt-no-transitions')
        .attr('x', W / 2)
        .attr('y', TT_STRIP_TOP_H + GH / 2 + TT_NODE_R + 26)
        .attr('text-anchor', 'middle')
        .attr('font-size', 10)
        .style('fill', disconnected > 0 ? TT_C_MATCHED : TT_LABEL_CLR)
        .style('pointer-events', 'none')
        .text(disconnected > 0
          ? `no transitions declared — ${disconnected} multi-event sequence${disconnected > 1 ? 's' : ''}`
          : nodes.length === 1
            ? 'single event — no transitions'
            : `no transitions — ${sequences.length} single-event sequence${sequences.length > 1 ? 's' : ''}`);
    }

    // Drag — pin on drop
    const drag = d3.drag<SVGCircleElement, TTNode>()
      .on('start', (event, d) => {
        if (!event.active) sim.alphaTarget(0.3).restart();
        d.fx = d.x; d.fy = d.y;
      })
      .on('drag',  (event, d) => { d.fx = event.x; d.fy = event.y; })
      .on('end',   (event, d) => {
        if (!event.active) sim.alphaTarget(0);
        d.fx = d.x; d.fy = d.y;
      });
    node.call(drag as any);

    // Double-click to unpin
    node.on('dblclick', function(_, d) {
      d.fx = null; d.fy = null;
      sim.alpha(0.3).restart();
    });

    // Hover: dim non-connected nodes / edges, highlight connected, and
    // surface the per-node Event Vector + active/inactive tooltip.
    node
      .on('mouseover', function(event: MouseEvent, d) {
        d3.select(this).attr('r', TT_NODE_R + 3);
        node.style('opacity', (n: TTNode) => n.id === d.id ? 1 : 0.25);
        link.style('opacity', (l: TTLink) => {
          const src = typeof l.source === 'object' ? (l.source as TTNode).id : l.source as string;
          const tgt = typeof l.target === 'object' ? (l.target as TTNode).id : l.target as string;
          return src === d.id || tgt === d.id ? 1 : TT_EDGE_OP_DIM;
        });
        label.style('opacity', (n: TTNode) => n.id === d.id ? 1 : 0.15);

        const rect = containerRef.current?.getBoundingClientRect();
        const x = rect ? event.clientX - rect.left : 0;
        const y = rect ? event.clientY - rect.top  : 0;
        const liveNow = liveRef.current;
        const isActive = liveNow.activatedIds.has(d.id) || liveNow.matchedIds.has(d.id);
        setNodeTip({ node: d, x, y, isActive });
      })
      .on('mousemove', function(event: MouseEvent, d) {
        const rect = containerRef.current?.getBoundingClientRect();
        const x = rect ? event.clientX - rect.left : 0;
        const y = rect ? event.clientY - rect.top  : 0;
        const liveNow = liveRef.current;
        const isActive = liveNow.activatedIds.has(d.id) || liveNow.matchedIds.has(d.id);
        setNodeTip({ node: d, x, y, isActive });
      })
      .on('mouseout', function() {
        d3.select(this).attr('r', TT_NODE_R);
        node.style('opacity', 1);
        // 1, not TT_EDGE_OP. `style.opacity` multiplies with the `stroke-opacity`
        // already on the line, so resetting this channel to the base opacity
        // squared it: 0.45 x 0.45 = 0.2025 effective, a 1.80:1 contrast ratio on
        // the tooltip panel — below the 3:1 floor for a graphical object, and
        // permanent for the life of the tooltip. One hover over any event node
        // made every transition in the sequence vanish, which is exactly the
        // report in #89. The sibling this component's header says it matches,
        // CriticalEventGraphView.tsx:699, resets to 1.
        link.style('opacity', 1);
        label.style('opacity', 1);
        setNodeTip(null);
      });

    // Force simulation
    const sim = d3.forceSimulation<TTNode>(nodes)
      .force('link',      d3.forceLink<TTNode, TTLink>(links).id(d => d.id).distance(60).strength(1))
      .force('charge',    d3.forceManyBody<TTNode>().strength(-160))
      .force('collision', d3.forceCollide<TTNode>().radius(TT_NODE_R + 7))
      .force('x',         d3.forceX<TTNode>(d => d.cx).strength(0.35))
      .force('y',         d3.forceY<TTNode>(d => d.cy).strength(0.35));

    simRef.current = sim;

    sim.on('tick', () => {
      link
        .attr('x1', d => (d.source as TTNode).x ?? 0)
        .attr('y1', d => (d.source as TTNode).y ?? 0)
        .attr('x2', d => (d.target as TTNode).x ?? 0)
        .attr('y2', d => (d.target as TTNode).y ?? 0);
      node.attr('cx', d => d.x ?? 0).attr('cy', d => d.y ?? 0);
      label.attr('x', d => d.x ?? 0).attr('y', d => d.y ?? 0);
    });

    return () => { sim.stop(); };
  }, [sequences, markerBase]);

  // ── Live update: animate transitions + repaint vector strips ────────────
  // Runs whenever `live` changes (every WebSocket step).  Does not touch
  // simulation forces or node positions — purely a visual overlay.
  useEffect(() => {
    if (!svgRef.current) return;
    const svg     = d3.select(svgRef.current);
    const nodeSel = nodeSelRef.current;
    const linkSel = linkSelRef.current;

    if (nodeSel) {
      nodeSel.each(function(d: TTNode) {
        const sel = d3.select(this);
        const isActivated = live.activatedIds.has(d.id);
        const isMatched   = live.matchedIds.has(d.id);
        // Cancel any in-flight transition to keep state deterministic.
        sel.interrupt();

        if (isActivated) {
          sel.style('stroke', TT_C_ACTIVE).attr('stroke-width', 4);
          // Single pulse: radius grows then settles back.
          sel.attr('r', TT_NODE_R)
            .transition().duration(220).attr('r', TT_NODE_R + 5)
            .transition().duration(320).attr('r', TT_NODE_R);
        } else if (isMatched) {
          sel.style('stroke', TT_C_MATCHED).attr('stroke-width', 3).attr('r', TT_NODE_R);
        } else {
          sel.style('stroke', ttStroke(d)).attr('stroke-width', ttStrokeW(d)).attr('r', TT_NODE_R);
        }
      });
    }

    if (linkSel) {
      linkSel.each(function(d: TTLink) {
        const sel = d3.select(this);
        const tgtId = typeof d.target === 'object' ? (d.target as TTNode).id : d.target as string;
        // An edge "transitions" when its target vector activates this step —
        // that's the CES advancing from source → target.
        const isTransition = live.activatedIds.has(tgtId);
        sel.interrupt();

        if (isTransition) {
          sel.style('stroke', TT_C_ACTIVE).attr('stroke-opacity', 0.95)
             .attr('marker-end', markerRef.current.active);
          sel.attr('stroke-width', 3)
            .transition().duration(220).attr('stroke-width', 5)
            .transition().duration(380).attr('stroke-width', 2.5);
        } else {
          // Back to the base paint — through the constants, not a second copy of
          // their values. This branch runs on every WebSocket step, so a literal
          // here silently overrode the base set at join time: in a live universe
          // the edges were repainted to the old 0.45 within one step of the
          // tooltip opening, whatever the join had drawn. Found only by checking
          // a running universe; a test with no step traffic never reaches it.
          sel.style('stroke', TT_EDGE_CLR).attr('stroke-width', TT_EDGE_W)
             .attr('stroke-opacity', TT_EDGE_OP).attr('marker-end', markerRef.current.idle);
        }
      });
    }

    // Repaint input/output strips with the current step's vectors.
    drawVectorStrip(
      svg.select<SVGGElement>('g.tt-strip-input').node(),
      'IN', live.inputRegion, live.inputEvent ?? [], live.activatedIds.size > 0,
    );
    drawVectorStrip(
      svg.select<SVGGElement>('g.tt-strip-output').node(),
      'OUT', live.outputRegion ?? null, (live.outputVector ?? []) as number[], live.hasOutput,
    );

    // Refresh the per-node hover tooltip's active flag if the cursor is
    // still parked on a node when a new engine step lands.
    setNodeTip(prev => {
      if (!prev) return prev;
      const nowActive = live.activatedIds.has(prev.node.id) || live.matchedIds.has(prev.node.id);
      return nowActive === prev.isActive ? prev : { ...prev, isActive: nowActive };
    });
  }, [live]);

  useEffect(() => () => { simRef.current?.stop(); }, []);

  if (!sequences.length) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: '100%', fontSize: 10, color: 'var(--re-text-2)', fontStyle: 'italic',
      }}>
        no sequences
      </div>
    );
  }

  return (
    <div ref={containerRef} style={{ width: '100%', height: '100%', position: 'relative', overflow: 'hidden' }}>
      <svg ref={svgRef} style={{ width: '100%', height: '100%', cursor: 'grab' }} />
      {nodeTip && <NodeEventTip tip={nodeTip} containerRef={containerRef} />}
    </div>
  );
};

// ── NodeEventTip ─────────────────────────────────────────────────────────────
// Per-node hover overlay rendered inside the machine CES tooltip.
// Shows the event vector (elements with comparator + threshold) and an
// active/inactive badge driven by the live step state.

const NodeEventTip: React.FC<{
  tip: NodeTipState;
  containerRef: React.RefObject<HTMLDivElement | null>;
}> = ({ tip, containerRef }) => {
  const { node, x, y, isActive } = tip;
  const cw = containerRef.current?.clientWidth ?? 380;
  const ch = containerRef.current?.clientHeight ?? 300;
  const TIP_W = 220;
  const TIP_MAX_H = 200;
  // Flip to the other side of the cursor near the container edges so the
  // tooltip never clips outside the host machine tooltip.
  const left = x + TIP_W + 12 > cw ? Math.max(4, x - TIP_W - 12) : x + 12;
  const top  = y + TIP_MAX_H + 12 > ch ? Math.max(4, y - TIP_MAX_H - 8) : y + 8;
  return (
    <div
      style={{
        position: 'absolute', left, top, width: TIP_W, maxHeight: TIP_MAX_H,
        background: 'rgba(15, 23, 42, 0.96)',
        border: '1px solid #334155', borderRadius: 6,
        boxShadow: '0 6px 18px rgba(0,0,0,0.5)',
        padding: '8px 10px', pointerEvents: 'none',
        fontSize: 11, color: '#e2e8f0', zIndex: 5,
        overflow: 'hidden', display: 'flex', flexDirection: 'column',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
        <span style={{ fontWeight: 700, color: '#7dd3fc', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {node.label}
        </span>
        <span
          style={{
            fontSize: 9, fontWeight: 700, letterSpacing: 0.5,
            padding: '2px 6px', borderRadius: 3,
            background: isActive ? '#06b6d4' : '#334155',
            color: isActive ? '#0b1220' : '#94a3b8',
          }}
        >
          {isActive ? 'ACTIVE' : 'INACTIVE'}
        </span>
      </div>
      <div style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
        Event Vector ({node.elements.length})
      </div>
      <div style={{ overflowY: 'auto', background: 'rgba(2, 6, 23, 0.5)', borderRadius: 4, padding: 4 }}>
        {node.elements.length === 0 && (
          <div style={{ fontStyle: 'italic', color: '#475569', padding: '2px 4px' }}>no elements</div>
        )}
        {node.elements.map((el, i) => (
          <div key={i} style={{ display: 'flex', gap: 6, fontFamily: 'monospace', fontSize: 10, lineHeight: '14px' }}>
            <span style={{ color: '#64748b', width: 22, textAlign: 'right' }}>[{i}]</span>
            <span style={{ color: '#22c55e', width: 50, fontWeight: 600 }}>{el.value.toFixed(3)}</span>
            <span style={{ color: '#94a3b8', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {el.comparatorType}
              {el.threshold !== undefined ? ` (${el.threshold.toFixed(2)})` : ''}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

// drawVectorStrip — paint a label + per-cell value visualization inside
// the supplied <g>.  Clears and re-draws on every call so the strip
// stays synchronised with the latest WebSocket step.  Cell brightness
// scales with |value| so non-zero activations are visible at a glance.
function drawVectorStrip(
  gNode: SVGGElement | null,
  kind: 'IN' | 'OUT',
  region: { offset: number; length: number } | null | undefined,
  values: number[],
  active: boolean,
): void {
  if (!gNode) return;
  const g = d3.select(gNode);
  g.selectAll('*').remove();
  const containerSvg = gNode.ownerSVGElement;
  if (!containerSvg) return;
  const W = containerSvg.clientWidth || 380;

  const LABEL_W  = 72;
  const CELL_W   = 16;
  const CELL_GAP = 2;
  const CELL_H   = 14;
  const STRIP_H  = kind === 'IN' ? TT_STRIP_TOP_H : TT_STRIP_BOT_H;
  const baseY    = (STRIP_H - CELL_H) / 2;
  const accent   = kind === 'IN' ? '#60a5fa' : '#f59e0b';

  // Backdrop strip — distinguishes the strip area from the graph above/below.
  g.append('rect')
    .attr('x', 0).attr('y', 0).attr('width', W).attr('height', STRIP_H)
    .attr('fill', kind === 'IN' ? 'rgba(59, 130, 246, 0.10)' : 'rgba(245, 158, 11, 0.10)');

  // Thin accent line separating the strip from the graph.
  g.append('line')
    .attr('x1', 0).attr('x2', W)
    .attr('y1', kind === 'IN' ? STRIP_H : 0)
    .attr('y2', kind === 'IN' ? STRIP_H : 0)
    .attr('stroke', accent).attr('stroke-opacity', 0.35).attr('stroke-width', 1);

  // Kind label + region annotation
  const labelText = region
    ? `${kind} [${region.offset}:${region.offset + region.length - 1}]`
    : `${kind}`;
  g.append('text')
    .attr('x', 6).attr('y', STRIP_H / 2 + 4)
    .attr('font-size', 9).attr('font-weight', 700)
    .attr('letter-spacing', 0.5)
    .style('fill', kind === 'IN' ? accent : (active ? '#fbbf24' : TT_LABEL_CLR))
    .text(labelText);

  // Capacity for cells in the remaining width
  const availW   = Math.max(0, W - LABEL_W - 8);
  const maxCells = Math.max(0, Math.floor(availW / (CELL_W + CELL_GAP)));
  const showCount = Math.min(values.length, maxCells);

  for (let i = 0; i < showCount; i++) {
    const v    = values[i] ?? 0;
    const norm = Math.max(0, Math.min(1, Math.abs(v)));
    const fill = kind === 'IN'
      ? `rgba(59, 130, 246, ${0.18 + norm * 0.72})`
      : `rgba(245, 158, 11, ${0.18 + norm * 0.72})`;
    const cx = LABEL_W + i * (CELL_W + CELL_GAP);
    g.append('rect')
      .attr('x', cx).attr('y', baseY)
      .attr('width', CELL_W).attr('height', CELL_H).attr('rx', 2)
      .attr('fill', fill)
      .attr('stroke', norm > 0.5 ? accent : 'rgba(148, 163, 184, 0.25)')
      .attr('stroke-width', norm > 0.5 ? 1 : 0.5);
    g.append('text')
      .attr('x', cx + CELL_W / 2).attr('y', baseY + CELL_H / 2 + 3)
      .attr('text-anchor', 'middle')
      .attr('font-size', 8).attr('font-weight', 600)
      .style('fill', norm > 0.5 ? '#0b1220' : TT_TEXT_CLR)
      .text(formatCellValue(v));
  }
  if (values.length > showCount) {
    const cx = LABEL_W + showCount * (CELL_W + CELL_GAP);
    g.append('text')
      .attr('x', cx + 2).attr('y', STRIP_H / 2 + 4)
      .attr('font-size', 9).style('fill', TT_LABEL_CLR)
      .text(`+${values.length - showCount}`);
  }
  if (values.length === 0) {
    g.append('text')
      .attr('x', LABEL_W).attr('y', STRIP_H / 2 + 4)
      .attr('font-size', 9).style('fill', TT_LABEL_CLR)
      .attr('font-style', 'italic')
      .text(kind === 'IN' ? '(no input yet)' : (region ? '(no output yet)' : '(no output region)'));
  }
}

function formatCellValue(v: number): string {
  if (v === 0) return '0';
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10)  return v.toFixed(1);
  return v.toFixed(2);
}

// ── SequenceTooltip ───────────────────────────────────────────────────────────

const SequenceTooltip: React.FC<{
  tooltip: TooltipState;
  live: TooltipLiveResult;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onPin: () => void;
  onClose: () => void;
}> = ({ tooltip, live, onMouseEnter, onMouseLeave, onPin, onClose }) => {
  const { x, y, pinned, name, data } = tooltip;

  // Totals across every sequence the machine declares. Shown in the header so
  // that "0 transitions" is readable as a fact about the machine rather than as
  // a tooltip that failed to draw (#89).
  const seqCounts = useMemo(() => {
    const seqs = data?.sequences ?? [];
    return {
      events:      seqs.reduce((n, q) => n + q.nodes.length, 0),
      transitions: seqs.reduce((n, q) => n + q.edges.length, 0),
    };
  }, [data]);

  // Placement, portalling and re-placement on resize are FloatingTooltip's.
  return (
    <FloatingTooltip
      anchor={{ x, y }}
      className={`mgv-tooltip${pinned ? ' mgv-tooltip-pinned' : ''}`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="mgv-tooltip-header">
        <span className="mgv-tooltip-title">{name}</span>
        <div className="mgv-tooltip-btns">
          <button
            className={`mgv-tooltip-pin${pinned ? ' active' : ''}`}
            onClick={onPin}
            title={pinned ? 'Unpin' : 'Pin'}
          >⊕</button>
          <button className="mgv-tooltip-close" onClick={onClose} title="Close">✕</button>
        </div>
      </div>

      {data?.error ? (
        <div className="mgv-tooltip-loading" role="alert">{data.error}</div>
      ) : data ? (
        <>
          {data.description && (
            <div className="mgv-tooltip-desc">{data.description}</div>
          )}
          <div className="mgv-tooltip-seq-hdr">
            Event Sequences
            {/* Counts, so an empty graph is legible as data rather than as a
                failed render — the ambiguity #89 reported. */}
            <span style={{ marginLeft: 8, color: TT_LABEL_CLR, fontWeight: 400 }}>
              · {seqCounts.events} event{seqCounts.events === 1 ? '' : 's'}
              {' · '}
              <span style={{ color: seqCounts.transitions === 0 ? TT_LABEL_CLR : TT_TEXT_CLR,
                             fontWeight: seqCounts.transitions === 0 ? 400 : 600 }}>
                {seqCounts.transitions} transition{seqCounts.transitions === 1 ? '' : 's'}
              </span>
            </span>
            {live.stepNumber != null && live.activityReported === false && (
              <span style={{ marginLeft: 8, color: '#f59e0b', fontWeight: 400 }}
                    title="The step stream carried no per-sequence activity for this machine">
                · step {live.stepNumber} · no activity reported by the engine
              </span>
            )}
            {live.stepNumber != null && live.activityReported !== false && (
              <span style={{ marginLeft: 8, color: TT_LABEL_CLR, fontWeight: 400 }}>
                · step {live.stepNumber}
                {live.activatedIds.size > 0 && (
                  <span style={{ marginLeft: 6, color: TT_C_ACTIVE, fontWeight: 700 }}>
                    {live.activatedIds.size} active
                  </span>
                )}
              </span>
            )}
          </div>
          <div className="mgv-tooltip-body">
            <TooltipSeqGraph sequences={data.sequences} live={live} />
          </div>
          <div className="mgv-tooltip-foot">
            <span style={{ color: '#3b82f6' }}>◆ Initial</span>
            <span style={{ color: '#64748b' }}>● Intermediate</span>
            <span style={{ color: '#f59e0b' }}>○ Terminal</span>
            <span style={{ color: TT_C_ACTIVE }}>✦ Activated</span>
            <span style={{ color: TT_C_MATCHED }}>○ Matched</span>
          </div>
        </>
      ) : (
        <div className="mgv-tooltip-loading">Loading sequences…</div>
      )}
    </FloatingTooltip>
  );
};

// ── Public surface ────────────────────────────────────────────────────────────
export {
  SequenceTooltip, TooltipSeqGraph, NodeEventTip, EMPTY_LIVE,
  exportToTooltipData, fetchTooltipMachineData, stepToTooltipLive,
};
export type {
  TooltipState,
  TooltipMachineData,
  TooltipSeq,
  TooltipSeqNode,
  TooltipVectorElement,
  TooltipLiveResult,
};
