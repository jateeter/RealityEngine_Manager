/**
 * machineDomains - Classify machines into domains-of-effect.
 *
 * Powers domain-aware layout, coloring, and filtering across visualizer
 * components (interconnection graph, input strip, legend).
 *
 * Classification signals (first match wins):
 *   1. metadata.category         (enum match; explicit author override)
 *   2. id prefix / name prefix  (e.g. "localai/", "DC", "AI")
 *   3. metadata.domain free-text (substring match against a keyword table)
 *   4. metadata.tags             (any match against a keyword table)
 */

export type DomainId =
  | 'healthservices'
  | 'healthpersonal'
  | 'lifebalance'
  | 'builtspace'
  | 'transportation'
  | 'legalservices'
  | 'communityservices'
  | 'agriculture'
  | 'datacenter'
  | 'digitallogic'
  | 'ai'
  | 'energy'
  | 'general';

export interface DomainDef {
  id: DomainId;
  label: string;
  short: string;
  // Ring color on node borders + legend swatch
  color: string;
  // Soft fill (hex with alpha suffix) used for cluster hull backgrounds
  fill: string;
  // Where this domain's cluster gravitates (unit coords; 0..1 × width/height)
  anchor: { x: number; y: number };
  description: string;
}

// 4×4 grid layout (4 cols × 4 rows):
//   x = 0.125 | 0.375 | 0.625 | 0.875
//   y = 0.125 | 0.375 | 0.625 | 0.875
// Each domain occupies one cell, anchored at its centre; MachineGraphView
// places a domain's nodes around its anchor.
export const DOMAINS: Record<DomainId, DomainDef> = {
  healthservices: {
    id: 'healthservices',
    label: 'Health Services',
    short: 'HS',
    color: '#22c55e',
    fill: 'rgba(34, 197, 94, 0.18)',
    anchor: { x: 0.125, y: 0.125 },
    description: 'Public health systems, community care delivery, health program evaluation',
  },
  lifebalance: {
    id: 'lifebalance',
    label: 'Life Balance',
    short: 'LB',
    color: '#ec4899',
    fill: 'rgba(236, 72, 153, 0.18)',
    anchor: { x: 0.375, y: 0.125 },
    description: 'Lifestyle medicine, psychiatric care, nutrition, sleep, CGM, metabolic health',
  },
  healthpersonal: {
    id: 'healthpersonal',
    label: 'Personal Health',
    short: 'PH',
    color: '#14b8a6',
    fill: 'rgba(20, 184, 166, 0.18)',
    anchor: { x: 0.625, y: 0.125 },
    description: 'Home health, assisted living, elder care, care transitions',
  },
  builtspace: {
    id: 'builtspace',
    label: 'Built Space / WELL',
    short: 'BS',
    color: '#6366f1',
    fill: 'rgba(99, 102, 241, 0.18)',
    anchor: { x: 0.875, y: 0.125 },
    description: 'WELL Building Standard operations — air, water, light, thermal, acoustics, occupant health',
  },
  transportation: {
    id: 'transportation',
    label: 'Transportation',
    short: 'TR',
    color: '#f97316',
    fill: 'rgba(249, 115, 22, 0.18)',
    anchor: { x: 0.125, y: 0.375 },
    description: 'Transit fleet operations — dispatch, charging, depot, rider experience, workforce',
  },
  legalservices: {
    id: 'legalservices',
    label: 'Legal Services',
    short: 'LS',
    color: '#eab308',
    fill: 'rgba(234, 179, 8, 0.18)',
    anchor: { x: 0.375, y: 0.375 },
    description: 'IP portfolio, patent filing, trademark, copyright, legal operations',
  },
  communityservices: {
    id: 'communityservices',
    label: 'Community Services',
    short: 'CS',
    color: '#0ea5e9',
    fill: 'rgba(14, 165, 233, 0.18)',
    anchor: { x: 0.625, y: 0.375 },
    description: 'Benefits eligibility, case management, service delivery, community outreach',
  },
  agriculture: {
    id: 'agriculture',
    label: 'Agriculture',
    short: 'Ag',
    color: '#84cc16',
    fill: 'rgba(132, 204, 22, 0.18)',
    anchor: { x: 0.875, y: 0.375 },
    description: 'Indoor growing, aquaculture, irrigation, crop steering, IPM, harvest',
  },
  datacenter: {
    id: 'datacenter',
    label: 'Data Center',
    short: 'DC',
    color: '#f59e0b',
    fill: 'rgba(245, 158, 11, 0.18)',
    anchor: { x: 0.125, y: 0.625 },
    description: 'DC monitoring, cooling, power, network, storage, SRE, change management',
  },
  digitallogic: {
    id: 'digitallogic',
    label: 'Digital Logic',
    short: 'DL',
    color: '#06b6d4',
    fill: 'rgba(6, 182, 212, 0.18)',
    anchor: { x: 0.375, y: 0.625 },
    description: 'Digital logic primitives — flip-flops, Kleene patterns, regular expressions, ASIC patterns',
  },
  ai: {
    id: 'ai',
    label: 'AI Infrastructure',
    short: 'AI',
    color: '#a855f7',
    fill: 'rgba(168, 85, 247, 0.18)',
    anchor: { x: 0.625, y: 0.625 },
    description: 'AI model serving, capacity throttling, cooling, power, RAG routing, inference infra',
  },
  energy: {
    id: 'energy',
    label: 'Energy',
    short: 'EN',
    color: '#ef4444',
    fill: 'rgba(239, 68, 68, 0.18)',
    anchor: { x: 0.875, y: 0.625 },
    description: 'Community microgrids — solar fleets, battery storage, grid quality/stability, dispatch',
  },
  general: {
    id: 'general',
    label: 'General',
    short: 'Gen',
    color: '#94a3b8',
    fill: 'rgba(148, 163, 184, 0.18)',
    anchor: { x: 0.125, y: 0.875 },
    description: 'Unclassified or multi-domain machines',
  },
};

// Per-cell half-extents (as fractions of canvas) — sized so each domain's
// bounding box fits inside its grid cell with a small inter-cell gap.
// 4×4 grid: x-spacing = 0.25, y-spacing = 0.25.
// Half-extents leave ~0.04 horiz and ~0.04 vert as gap between adjacent cells.
export const DOMAIN_BOX_HALF = { x: 0.105, y: 0.105 };

export const DOMAIN_ORDER: DomainId[] = [
  'healthservices', 'lifebalance', 'healthpersonal', 'builtspace',
  'transportation', 'legalservices', 'communityservices', 'agriculture',
  'datacenter', 'digitallogic', 'ai', 'energy', 'general',
];

// ── Keyword tables (all lowercase; matched against lowercased input) ──────────

const HEALTH_KEYWORDS = [
  'health-services', 'health services', 'public-health', 'public health',
  'community-health', 'community health', 'evaluability', 'maternal',
];

const HEALTH_PERSONAL_KEYWORDS = [
  'elder-care', 'eldercare', 'health-personal', 'assisted living',
  'home health', 'care transition', 'residential', 'clinical',
  'patient', 'healthcare', 'facilitiesmaintenance', 'facilities-maintenance',
];

const LIFE_BALANCE_KEYWORDS = [
  'life-balance', 'life balance', 'lifestyle-psychiatry', 'lifestyle psychiatry',
  'metabolic-health', 'metabolic health', 'cgm', 'nutrition', 'sleep-circadian',
  'adolescent-psychiatry', 'temperament',
];

const BUILT_SPACE_KEYWORDS = [
  'built-space', 'built space', 'well-building', 'well building', 'occupant',
  'biophilia', 'thermal-comfort', 'air-quality', 'acoustics',
];

const TRANSPORTATION_KEYWORDS = [
  'transportation', 'transit', 'fleet', 'bus', 'rider', 'depot',
  'public-transit', 'public transit',
];

const LEGAL_KEYWORDS = [
  'legal-services', 'legal services', 'intellectual-property', 'intellectual property',
  'patent', 'trademark', 'copyright', 'ip-portfolio', 'ip portfolio',
];

const AG_KEYWORDS = [
  'agriculture', 'agricultural', 'indoor growing', 'indoor farm', 'greenhouse',
  'hydroponics', 'irrigation', 'nutrient solution', 'photosynthesis', 'photoperiod',
  'harvest', 'crop', 'plant growth', 'zone temperature', 'atmospheric co2',
  'pest', 'ipm', 'yield optimization', 'grow cycle', 'growing system', 'aquaculture',
];

const CS_KEYWORDS = [
  'community services', 'community-services', 'social services', 'social-services',
  'benefits eligibility', 'case management', 'caseworker', 'service delivery',
  'community outreach', 'referral network', 'qualification workflow', 'document signing',
  'enrollment coordination', 'snap', 'liheap', 'community access', 'intake assessment',
];

const DC_KEYWORDS = [
  'data center', 'data-center', 'datacenter', 'cooling', 'power efficiency',
  'network burst', 'network throttle', 'memory pressure',
  'memory alert', 'critical alert', 'dccriticalsynthesizer',
];

const DL_KEYWORDS = [
  'digital-logic', 'digital logic', 'state-machine', 'state machine',
  'pattern-matching', 'pattern matching', 'flipflop', 'flip-flop',
  'kleene', 'multistep', 'rs flipflop', 'rs2', 'asic', 'regular-expression',
  'logical-infrastructure', 'logical infrastructure',
];

const AI_KEYWORDS = [
  'localai', 'ai-pipeline', 'ai infrastructure', 'ai model', 'rag',
  'langgraph', 'llm', 'inference', 'corrective-rag', 'agent context',
  'session rag', 'session agent', 'ai capacity', 'ai cooling', 'ai hardware',
  'ai power', 'ai security', 'ai-services',
];

const ENERGY_KEYWORDS = [
  'new-energy', 'new energy', 'microgrid', 'community microgrid',
  'solar', 'battery storage', 'battery-storage', 'grid quality',
  'grid stability', 'feeder', 'pcc synchronization', 'energy dispatch',
];

// ── Shape ────────────────────────────────────────────────────────────────────

export interface ClassifiedMachine {
  domain: DomainId;
  isExternal: boolean;
  reason: string;
}

interface MinimalMachine {
  id?: string;
  name?: string;
  description?: string;
  metadata?: Record<string, any>;
}

// ── Classification ───────────────────────────────────────────────────────────

const anyKeyword = (haystack: string, keywords: string[]): string | null => {
  const h = haystack.toLowerCase();
  for (const k of keywords) if (h.includes(k)) return k;
  return null;
};

export function classifyMachine(m: MinimalMachine): ClassifiedMachine {
  const id = (m.id ?? '').toLowerCase();
  const name = (m.name ?? '').toLowerCase();
  const meta = m.metadata ?? {};
  const category = (meta.category ?? '').toString().toLowerCase();
  const metaDomain = (meta.domain ?? '').toString().toLowerCase();
  const author = (meta.author ?? '').toString().toLowerCase();
  const tags: string[] = Array.isArray(meta.tags)
    ? meta.tags.map(t => String(t).toLowerCase())
    : [];

  const isExternal =
    id.startsWith('localai/') ||
    name.startsWith('localai/') ||
    author.includes('localaistack');

  // 1) metadata.category — explicit author override (most reliable signal)
  if (category === 'health-services')
    return { domain: 'healthservices', isExternal, reason: `category=${category}` };
  if (category === 'life-balance')
    return { domain: 'lifebalance', isExternal, reason: `category=${category}` };
  if (category === 'health-personal' || category === 'elder-care' || category === 'eldercare' || category === 'healthcare')
    return { domain: 'healthpersonal', isExternal, reason: `category=${category}` };
  if (category === 'built-space')
    return { domain: 'builtspace', isExternal, reason: `category=${category}` };
  if (category === 'transportation')
    return { domain: 'transportation', isExternal, reason: `category=${category}` };
  if (category === 'legal-services')
    return { domain: 'legalservices', isExternal, reason: `category=${category}` };
  if (category === 'community-services' || category === 'social-services' || category === 'community-care')
    return { domain: 'communityservices', isExternal, reason: `category=${category}` };
  if (category === 'agriculture' || category === 'indoor-growing' || category === 'crop-management' || category === 'hydroponics')
    return { domain: 'agriculture', isExternal, reason: `category=${category}` };
  if (category === 'data-center' || category === 'datacenter' || category === 'monitoring' || category === 'ai-infrastructure')
    return { domain: 'datacenter', isExternal, reason: `category=${category}` };
  if (category === 'digital-logic' || category === 'state-machine' || category === 'pattern-matching')
    return { domain: 'digitallogic', isExternal, reason: `category=${category}` };
  if (category === 'ai-services' || category === 'ai-pipeline' || category === 'ai')
    return { domain: 'ai', isExternal, reason: `category=${category}` };
  if (category === 'energy' || category === 'new-energy')
    return { domain: 'energy', isExternal, reason: `category=${category}` };

  // 2) Strong id/name prefixes
  if (name.startsWith('enx') || id.startsWith('enx') || id.startsWith('machine-enx'))
    return { domain: 'energy', isExternal, reason: 'id/name prefix "ENX"' };
  if (name.startsWith('dc') || id.startsWith('dc'))
    return { domain: 'datacenter', isExternal, reason: 'id/name prefix "DC"' };
  if (name.startsWith('ai') || id.startsWith('ai') || id.startsWith('localai/'))
    return { domain: 'ai', isExternal, reason: 'id/name prefix "AI"/"localai"' };
  if (name.startsWith('ag') || id.startsWith('ag'))
    return { domain: 'agriculture', isExternal, reason: 'id/name prefix "Ag"' };

  // 3) metadata.domain free-text match
  if (metaDomain) {
    if (anyKeyword(metaDomain, HEALTH_KEYWORDS))
      return { domain: 'healthservices', isExternal, reason: `metadata.domain ~ healthservices` };
    if (anyKeyword(metaDomain, LIFE_BALANCE_KEYWORDS))
      return { domain: 'lifebalance', isExternal, reason: `metadata.domain ~ lifebalance` };
    if (anyKeyword(metaDomain, HEALTH_PERSONAL_KEYWORDS))
      return { domain: 'healthpersonal', isExternal, reason: `metadata.domain ~ healthpersonal` };
    if (anyKeyword(metaDomain, BUILT_SPACE_KEYWORDS))
      return { domain: 'builtspace', isExternal, reason: `metadata.domain ~ builtspace` };
    if (anyKeyword(metaDomain, TRANSPORTATION_KEYWORDS))
      return { domain: 'transportation', isExternal, reason: `metadata.domain ~ transportation` };
    if (anyKeyword(metaDomain, LEGAL_KEYWORDS))
      return { domain: 'legalservices', isExternal, reason: `metadata.domain ~ legalservices` };
    if (anyKeyword(metaDomain, CS_KEYWORDS))
      return { domain: 'communityservices', isExternal, reason: `metadata.domain ~ communityservices` };
    if (anyKeyword(metaDomain, AG_KEYWORDS))
      return { domain: 'agriculture', isExternal, reason: `metadata.domain ~ agriculture` };
    if (anyKeyword(metaDomain, DC_KEYWORDS))
      return { domain: 'datacenter', isExternal, reason: `metadata.domain ~ datacenter` };
    if (anyKeyword(metaDomain, DL_KEYWORDS))
      return { domain: 'digitallogic', isExternal, reason: `metadata.domain ~ digitallogic` };
    if (anyKeyword(metaDomain, AI_KEYWORDS))
      return { domain: 'ai', isExternal, reason: `metadata.domain ~ ai` };
    if (anyKeyword(metaDomain, ENERGY_KEYWORDS))
      return { domain: 'energy', isExternal, reason: `metadata.domain ~ energy` };
  }

  // 4) tags
  for (const t of tags) {
    if (anyKeyword(t, HEALTH_KEYWORDS))
      return { domain: 'healthservices', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, LIFE_BALANCE_KEYWORDS))
      return { domain: 'lifebalance', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, HEALTH_PERSONAL_KEYWORDS))
      return { domain: 'healthpersonal', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, BUILT_SPACE_KEYWORDS))
      return { domain: 'builtspace', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, TRANSPORTATION_KEYWORDS))
      return { domain: 'transportation', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, LEGAL_KEYWORDS))
      return { domain: 'legalservices', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, CS_KEYWORDS))
      return { domain: 'communityservices', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, AG_KEYWORDS))
      return { domain: 'agriculture', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, DC_KEYWORDS))
      return { domain: 'datacenter', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, DL_KEYWORDS))
      return { domain: 'digitallogic', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, AI_KEYWORDS))
      return { domain: 'ai', isExternal, reason: `tag=${t}` };
    if (anyKeyword(t, ENERGY_KEYWORDS))
      return { domain: 'energy', isExternal, reason: `tag=${t}` };
  }

  // 5) description fallback
  const desc = (m.description ?? '').toLowerCase();
  if (anyKeyword(desc, HEALTH_KEYWORDS))
    return { domain: 'healthservices', isExternal, reason: 'description ~ healthservices' };
  if (anyKeyword(desc, LIFE_BALANCE_KEYWORDS))
    return { domain: 'lifebalance', isExternal, reason: 'description ~ lifebalance' };
  if (anyKeyword(desc, HEALTH_PERSONAL_KEYWORDS))
    return { domain: 'healthpersonal', isExternal, reason: 'description ~ healthpersonal' };
  if (anyKeyword(desc, BUILT_SPACE_KEYWORDS))
    return { domain: 'builtspace', isExternal, reason: 'description ~ builtspace' };
  if (anyKeyword(desc, TRANSPORTATION_KEYWORDS))
    return { domain: 'transportation', isExternal, reason: 'description ~ transportation' };
  if (anyKeyword(desc, LEGAL_KEYWORDS))
    return { domain: 'legalservices', isExternal, reason: 'description ~ legalservices' };
  if (anyKeyword(desc, CS_KEYWORDS))
    return { domain: 'communityservices', isExternal, reason: 'description ~ communityservices' };
  if (anyKeyword(desc, AG_KEYWORDS))
    return { domain: 'agriculture', isExternal, reason: 'description ~ agriculture' };
  if (anyKeyword(desc, DC_KEYWORDS))
    return { domain: 'datacenter', isExternal, reason: 'description ~ datacenter' };
  if (anyKeyword(desc, DL_KEYWORDS))
    return { domain: 'digitallogic', isExternal, reason: 'description ~ digitallogic' };
  if (anyKeyword(desc, AI_KEYWORDS))
    return { domain: 'ai', isExternal, reason: 'description ~ ai' };
  if (anyKeyword(desc, ENERGY_KEYWORDS))
    return { domain: 'energy', isExternal, reason: 'description ~ energy' };

  return { domain: 'general', isExternal, reason: 'unclassified fallback' };
}

export function domainColor(domain: DomainId): string {
  return DOMAINS[domain].color;
}

export function domainFill(domain: DomainId): string {
  return DOMAINS[domain].fill;
}

export function domainLabel(domain: DomainId): string {
  return DOMAINS[domain].label;
}

// ── Node roles ────────────────────────────────────────────────────────────────

import type { PEA2AStatus, PEIntegrationsStatus } from '../types';

export type NodeRole = 'standard' | 'interconnect' | 'agent-dispatcher';

export function getNodeRole(m: MinimalMachine): NodeRole {
  if ((m.name ?? '').includes('Interconnect')) return 'interconnect';
  const meta = m.metadata ?? {};
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map(t => String(t).toLowerCase())
    : [];
  if (
    tags.includes('agent-dispatcher') ||
    String(meta.function ?? '').toLowerCase().includes('agent dispatcher')
  ) {
    return 'agent-dispatcher';
  }
  return 'standard';
}

/**
 * True for any machine that dispatches work to an A2A agent (#489):
 * classic `agent-dispatcher` machines as well as cloneable document-workflow
 * dispatchers and machines carrying explicit `agentBinding` or
 * `documentAssetWorkflow` metadata.
 */
export function isA2ADispatcherMachine(m: MinimalMachine): boolean {
  if (getNodeRole(m) === 'agent-dispatcher') return true;
  const meta = m.metadata ?? {};
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map(t => String(t).toLowerCase())
    : [];
  if (
    tags.includes('cloneable-template') ||
    tags.includes('document-workflow-dispatcher') ||
    tags.includes('dispatchable-agent')
  ) {
    return true;
  }
  if (meta.documentAssetWorkflow || meta.agentBinding) {
    return true;
  }
  return false;
}

// The perceptual-space region reserved for OpenClaw ACP completion signals.
export const OPENCLAW_PS_REGION = { offset: 4210, length: 4 } as const;

// Synthetic node ID used to represent the OpenClaw gateway in the visualizer.
// It is never stored in the machine corpus.
export const OPENCLAW_NODE_ID = '__openclaw__' as const;

// Per-domain agent portal — one virtual node per domain that has dispatchers.
export function portalNodeId(domain: DomainId): string {
  return `__openclaw_portal_${domain}__`;
}

export function isPortalNode(id: string): boolean {
  return id.startsWith('__openclaw_portal_');
}

// Synthetic node IDs for A2A agent endpoints and the MCP gateway (#489).
export function a2aAgentNodeId(agentName: string): string {
  return `__a2a_agent_${agentName}__`;
}

export function isA2AAgentNode(id: string): boolean {
  return id.startsWith('__a2a_agent_');
}

export const MCP_GATEWAY_NODE_ID = '__mcp_gateway__' as const;

export function isMcpGatewayNode(id: string): boolean {
  return id === MCP_GATEWAY_NODE_ID;
}

export function isExternalInterconnectNode(id: string): boolean {
  return isPortalNode(id) || isA2AAgentNode(id) || isMcpGatewayNode(id);
}

export type PortalTransportLabel = 'OpenClaw Portal' | 'Agent Portal';

export function portalDisplayLabel(openClawEnabled: boolean): PortalTransportLabel {
  return openClawEnabled ? 'OpenClaw Portal' : 'Agent Portal';
}

export interface PortalNodeMetadata {
  isPortal: true;
  transportLabel: PortalTransportLabel;
  domainId: DomainId;
  domainLabel: string;
  domainColor: string;
  dispatchers: Array<{ id: string; name: string }>;
  buses: Array<{ id: string; name: string; psIn: string; psOut: string }>;
  semanticLanes: Array<{ fromDomain: string; toDomain: string }>;
  acpPsRegion: string;
  dispatcherCount: number;
}

export interface A2AAgentNodeMetadata {
  isA2AAgent: true;
  agentName: string;
  participation: string;
  enabled: boolean;
  reA2aVersion?: string;
  a2aVersion?: string;
  acsVersion?: string;
  tlsProfile?: string;
  mcpWrapped: boolean;
  policyDigest?: string | null;
  openSessions: number;
  pendingAsksCount: number;
  telemetry: {
    dispatchesTotal: number;
    dispatchesDelivered: number;
    dispatchesParked: number;
    dispatchesFailed: number;
    ingressTotal: number;
    ingressCommitted: number;
    mcpCallsTotal: number;
  };
  linkedDispatchers: Array<{ id: string; name: string }>;
}

export interface McpGatewayNodeMetadata {
  isMcpGateway: true;
  label: string;
  transport: string;
  mcpWrapped: boolean;
  integrationEnabled: boolean;
  integrationConnected: boolean;
  mcpCallsTotal: number;
  allowedTools: string[];
  linkedAgents: string[];
  linkedDispatchers: Array<{ id: string; name: string }>;
}

export interface ExternalInterconnectEdge {
  source: string;
  target: string;
  kind: 'a2a-dispatch' | 'mcp-tool';
}

export interface ExternalInterconnectsResult {
  a2aAgents: Map<string, A2AAgentNodeMetadata>;
  mcpGateway: McpGatewayNodeMetadata | null;
  edges: ExternalInterconnectEdge[];
}

export interface PortalSourceNode {
  id: string;
  name: string;
  domain?: DomainId | string;
  role?: NodeRole | string;
  inputMapping?: { offset: number; length: number };
  outputMapping?: { offset: number; length: number };
  metadata?: Record<string, any>;
}

export interface PortalSourceEdge {
  source: string | { id?: string; domain?: DomainId | string };
  target: string | { id?: string; domain?: DomainId | string };
  isCrossDomain?: boolean;
}

/**
 * Builds the canonical per-domain agent portal metadata map (keyed by
 * `portalNodeId(domain)`) shared by both 2D (`MachineGraphView`) and 3D
 * (`Graph3DView`) views so portal tooltips never drift (#488, #489).
 */
export function buildDomainPortals(
  nodes: readonly PortalSourceNode[],
  edges: readonly PortalSourceEdge[],
  options?: { openClawEnabled?: boolean },
): Map<string, PortalNodeMetadata> {
  const transportLabel = portalDisplayLabel(Boolean(options?.openClawEnabled));
  const domainById = new Map<string, DomainId>();
  const resolvedNodes = nodes
    .filter(n => !isExternalInterconnectNode(n.id))
    .map(n => {
      const domain = (
        n.domain && Object.prototype.hasOwnProperty.call(DOMAINS, n.domain)
          ? n.domain
          : classifyMachine(n).domain
      ) as DomainId;
      const role = (n.role ?? getNodeRole(n)) as NodeRole;
      domainById.set(n.id, domain);
      return { node: n, domain, role };
    });

  const dispatchersByDomain = new Map<DomainId, PortalSourceNode[]>();
  const busesByDomain = new Map<DomainId, PortalSourceNode[]>();
  for (const { node, domain, role } of resolvedNodes) {
    if (role === 'agent-dispatcher') {
      if (!dispatchersByDomain.has(domain)) dispatchersByDomain.set(domain, []);
      dispatchersByDomain.get(domain)!.push(node);
    } else if (role === 'interconnect') {
      if (!busesByDomain.has(domain)) busesByDomain.set(domain, []);
      busesByDomain.get(domain)!.push(node);
    }
  }

  const acpPsRegion = `PS[${OPENCLAW_PS_REGION.offset}:${OPENCLAW_PS_REGION.offset + OPENCLAW_PS_REGION.length - 1}]`;
  const result = new Map<string, PortalNodeMetadata>();

  for (const [domain, dispatchers] of dispatchersByDomain) {
    const domDef = DOMAINS[domain];
    const buses = busesByDomain.get(domain) ?? [];

    const lanePairsSeen = new Set<string>();
    const semanticLanes: Array<{ fromDomain: string; toDomain: string }> = [];
    for (const e of edges) {
      const srcDom = typeof e.source === 'object'
        ? ((e.source.domain as DomainId | undefined) ?? (e.source.id ? domainById.get(e.source.id) : undefined) ?? 'general')
        : (domainById.get(e.source) ?? 'general');
      const tgtDom = typeof e.target === 'object'
        ? ((e.target.domain as DomainId | undefined) ?? (e.target.id ? domainById.get(e.target.id) : undefined) ?? 'general')
        : (domainById.get(e.target) ?? 'general');
      if (srcDom === tgtDom) continue;
      if (srcDom !== domain && tgtDom !== domain) continue;
      const key = [srcDom, tgtDom].sort().join('|');
      if (lanePairsSeen.has(key)) continue;
      lanePairsSeen.add(key);
      semanticLanes.push({ fromDomain: srcDom, toDomain: tgtDom });
    }

    result.set(portalNodeId(domain), {
      isPortal: true,
      transportLabel,
      domainId: domain,
      domainLabel: domDef.label,
      domainColor: domDef.color,
      dispatchers: dispatchers.map(d => ({ id: d.id, name: d.name })),
      buses: buses.map(b => {
        const inMap = b.inputMapping ?? { offset: 0, length: 0 };
        const outMap = b.outputMapping ?? { offset: 0, length: 0 };
        return {
          id: b.id,
          name: b.name,
          psIn: `[${inMap.offset}:${inMap.offset + inMap.length - 1}]`,
          psOut: `[${outMap.offset}:${outMap.offset + outMap.length - 1}]`,
        };
      }),
      semanticLanes,
      acpPsRegion,
      dispatcherCount: dispatchers.length,
    });
  }

  return result;
}

function explicitBoundAgent(meta: Record<string, any> | undefined): string | null {
  if (!meta) return null;
  const binding = meta.agentBinding;
  if (typeof binding === 'string' && binding.trim()) return binding.trim();
  if (binding && typeof binding === 'object') {
    const candidate = binding.agentName ?? binding.agentId ?? binding.agent ?? binding.name;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const workflow = meta.documentAssetWorkflow;
  if (workflow && typeof workflow === 'object') {
    const candidate = workflow.agentName ?? workflow.agentId ?? workflow.agent;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

/**
 * Builds canonical A2A agent nodes, MCP gateway node, and interconnect edges
 * shared by both 2D (`MachineGraphView`) and 3D (`Graph3DView`) views (#489).
 */
export function buildExternalInterconnects(
  nodes: readonly PortalSourceNode[],
  options: {
    a2aStatus?: PEA2AStatus | null;
    integrationsStatus?: PEIntegrationsStatus | null;
    pendingAsksCount?: number;
    openClawEnabled?: boolean;
    portalDomains?: readonly DomainId[];
  } = {},
): ExternalInterconnectsResult {
  const {
    a2aStatus = null,
    integrationsStatus = null,
    pendingAsksCount = 0,
    openClawEnabled = false,
    portalDomains = [],
  } = options;

  const a2aAgents = new Map<string, A2AAgentNodeMetadata>();
  const edges: ExternalInterconnectEdge[] = [];

  const realNodes = nodes.filter(n => !isExternalInterconnectNode(n.id));
  const dispatchers = realNodes.filter(n => isA2ADispatcherMachine(n));

  // Resolve directory agent names from PE A2A status.
  const dirAgentsRaw = Array.isArray(a2aStatus?.directory?.agents)
    ? a2aStatus!.directory!.agents!
    : [];
  const agentNames: string[] = [];
  const seenNames = new Set<string>();
  for (const raw of dirAgentsRaw) {
    const name = String(raw ?? '').trim();
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    agentNames.push(name);
  }
  if (
    agentNames.length === 0 &&
    (a2aStatus?.enabled || a2aStatus?.participation === 'active' || (a2aStatus?.directory?.agentCount ?? 0) > 0)
  ) {
    agentNames.push('a2a-gateway');
  }

  const tel = a2aStatus?.telemetry;
  const normalizedTel = {
    dispatchesTotal:     tel?.dispatchesTotal     ?? 0,
    dispatchesDelivered: tel?.dispatchesDelivered ?? 0,
    dispatchesParked:    tel?.dispatchesParked    ?? 0,
    dispatchesFailed:    tel?.dispatchesFailed    ?? 0,
    ingressTotal:        tel?.ingressTotal        ?? 0,
    ingressCommitted:    tel?.ingressCommitted    ?? 0,
    mcpCallsTotal:       tel?.mcpCallsTotal       ?? 0,
  };

  const edgeKeys = new Set<string>();
  const addEdge = (source: string, target: string, kind: 'a2a-dispatch' | 'mcp-tool') => {
    const k = `${source}|${target}|${kind}`;
    if (edgeKeys.has(k)) return;
    edgeKeys.add(k);
    edges.push({ source, target, kind });
  };

  const agentNameSet = new Set(agentNames.map(a => a.toLowerCase()));

  for (const agentName of agentNames) {
    const nodeId = a2aAgentNodeId(agentName);
    const matchedDispatchers = dispatchers.filter(d => {
      const bound = explicitBoundAgent(d.metadata);
      if (!bound) return true;
      const lower = bound.toLowerCase();
      if (lower === agentName.toLowerCase()) return true;
      // If bound to a name not in directory, still connect so the link is not dropped.
      return !agentNameSet.has(lower);
    });

    a2aAgents.set(nodeId, {
      isA2AAgent: true,
      agentName,
      participation: a2aStatus?.participation ?? (a2aStatus?.enabled ? 'active' : 'not-active'),
      enabled: Boolean(a2aStatus?.enabled),
      reA2aVersion: a2aStatus?.agbom?.reA2aVersion ?? a2aStatus?.reA2aVersion,
      a2aVersion: a2aStatus?.agbom?.a2aVersion ?? a2aStatus?.a2aVersion,
      acsVersion: a2aStatus?.agbom?.acsVersion ?? a2aStatus?.acsVersion,
      tlsProfile: a2aStatus?.agbom?.tlsProfile,
      mcpWrapped: Boolean(a2aStatus?.agbom?.mcpWrapped),
      policyDigest: a2aStatus?.policyDigest ?? null,
      openSessions: a2aStatus?.openSessions ?? 0,
      pendingAsksCount,
      telemetry: normalizedTel,
      linkedDispatchers: matchedDispatchers.map(d => ({ id: d.id, name: d.name })),
    });

    for (const d of matchedDispatchers) {
      // Avoid redundant direct edge when OpenClaw is off and the dispatcher
      // already routes through its domain Agent Portal — wait: keep direct
      // edges for non-agent-dispatcher A2A workflow machines (like
      // cloneable-template / document-workflow-dispatcher), and connect domain
      // Agent Portals to the A2A agent as well so every path is traceable.
      addEdge(d.id, nodeId, 'a2a-dispatch');
    }

    if (!openClawEnabled) {
      for (const dom of portalDomains) {
        addEdge(portalNodeId(dom), nodeId, 'a2a-dispatch');
      }
    }
  }

  // MCP gateway node — surfaced when ACS wraps MCP, MCP calls were observed,
  // or the PE integrations status reports an `mcp` entry.
  const mcpEntry = integrationsStatus?.mcp as (Record<string, any> | undefined);
  const mcpWrapped = Boolean(a2aStatus?.agbom?.mcpWrapped);
  const mcpCallsTotal = normalizedTel.mcpCallsTotal;
  const hasMcp = mcpWrapped || mcpCallsTotal > 0 || Boolean(mcpEntry);

  let mcpGateway: McpGatewayNodeMetadata | null = null;
  if (hasMcp) {
    const allowedTools = Array.isArray(mcpEntry?.allowedTools)
      ? mcpEntry!.allowedTools.map(String)
      : [];
    const transport = typeof mcpEntry?.transport === 'string' && mcpEntry.transport
      ? mcpEntry.transport
      : (mcpWrapped ? 'ACS-wrapped MCP' : 'MCP');

    mcpGateway = {
      isMcpGateway: true,
      label: mcpWrapped ? 'MCP Gateway (ACS)' : 'MCP Gateway',
      transport,
      mcpWrapped,
      integrationEnabled: Boolean(mcpEntry?.enabled),
      integrationConnected: Boolean(mcpEntry?.connected),
      mcpCallsTotal,
      allowedTools,
      linkedAgents: [...agentNames],
      linkedDispatchers: dispatchers.map(d => ({ id: d.id, name: d.name })),
    };

    if (agentNames.length > 0) {
      for (const agentName of agentNames) {
        addEdge(a2aAgentNodeId(agentName), MCP_GATEWAY_NODE_ID, 'mcp-tool');
      }
    } else {
      for (const d of dispatchers) {
        addEdge(d.id, MCP_GATEWAY_NODE_ID, 'mcp-tool');
      }
    }
  }

  return { a2aAgents, mcpGateway, edges };
}
