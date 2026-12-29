export interface VectorNode {
  id: string;
  label: string;
  isInitial: boolean;
  isActive: boolean;
  hasOutput: boolean;
  wasJustMatched?: boolean; // True when a final event was active and just matched by input
  lastOutputVector?: OutputVector | null; // The last output produced, visible until next input
  elements: VectorElement[];
  metadata: Record<string, any>;
  outputEvents?: OutputVector[];
}

export interface VectorElement {
  value: number;
  comparatorType: string;
  threshold?: number;
}

export interface OutputVector {
  id: string;
  vector: number[];
  timestamp: number;
  metadata?: string | Record<string, any>;
  // Ordered chain of vector ids whose matches led to this output firing —
  // populated by the engine.  Surface in the CES tooltip so an operator
  // sees not just "RED fall" but the evidence chain that justified it.
  provenance?: string[];
}

export interface Edge {
  id: string;
  source: string;
  target: string;
}

export interface SequenceGraph {
  sequenceId: string;
  sequenceName: string;
  metadata: Record<string, any>;
  nodes: VectorNode[];
  edges: Edge[];
  // Mirrors the per-sequence entry in `GET /api/engine/stats`. Layer 2b renamed
  // the first two and left the other two behind; RealityEngine_Scala#88 finished
  // it, so these four are now the spelling the engine actually sends.
  stats: {
    totalEvents: number;
    activeEvents: number;
    initialEvents: number;
    outputEvents: number;
  };
}

export interface Machine {
  id: string;
  name: string;
  description: string;
  sequenceCount: number;
  totalEvents: number;
  sequenceIds: string[];
  sequences: Array<{
    id: string;
    name: string;
  }>;
  metadata: Record<string, any>;
  perceptualMapping?: {
    input: { offset: number; length: number };
    output: { offset: number; length: number };
    bitsPerElement?: number;
  };
  // Top-level life-safety / severity tag (life-safety machines drive STA-strict
  // loading + a tooltip badge in the visualizer).
  severity?: 'life-safety' | string;
  isExample: boolean;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number | null;
}

export interface MachineCreateRequest {
  name: string;
  description: string;
  sequenceIds?: string[];
  metadata?: Record<string, any>;
}

export interface MachineUpdateRequest {
  name?: string;
  description?: string;
  sequenceIds?: string[];
  metadata?: Record<string, any>;
}

export interface EngineStats {
  totalSequences: number;
  totalEvents: number;
  totalActiveVectors: number;
  sequenceStats: Array<{
    id: string;
    name: string;
    stats: any;
  }>;
}

// ===== Simulation Types =====

export type SimulationStatus = 'stopped' | 'playing' | 'paused';

export interface SimulationState {
  status: SimulationStatus;
  currentIndex: number;
  totalVectors: number;
  startTime: number | null;
  lastStepTime: number | null;
}

export interface ActivityEvent {
  id: string;
  type: 'vector-processed' | 'sequence-matched' | 'output-asserted' | 'transition' | 'error' | 'info';
  message: string;
  timestamp: number;
  severity: 'info' | 'success' | 'warning' | 'error';
  metadata?: Record<string, any>;
}

export interface WebSocketMessage {
  type: string;
  timestamp: number;
  [key: string]: any;
}

export interface TransitionResult {
  inputEvent: number[];
  timestamp: number;
  sequenceResults: Record<string, {
    matched: boolean;
    matchedEvents: string[];
    transitions: Array<{
      fromVectorId: string;
      toVectorId: string;
      timestamp: number;
    }>;
    outputsAsserted: OutputVector[];
  }>;
  totalOutputs: OutputVector[];
}

// ===== Perceptual Input Sequence Types =====

export interface VectorSequenceItem {
  id: string;
  vector: number[];
  timestamp: number;
  source: 'algorithmic' | 'random' | 'manual' | 'override';
  metadata?: any;
}

// ===== Perception Engine Source Types =====

export interface PERegion {
  offset: number;
  length: number;
}

export interface PETestSource {
  type: 'test';
  id: string;
  name: string;
  region: PERegion;
  active: boolean;
  origin?: string;
  machineId: string;
  machineName: string;
  sequenceName: string;
  inputs: number[][];
  loop: boolean;
}

export interface PESimulatedSource {
  type: 'simulated';
  id: string;
  name: string;
  region: PERegion;
  active: boolean;
  origin?: string;
  pattern: string;
  frequency: number;
  amplitude: number;
  dcOffset: number;
}

export interface PESensorSource {
  type: 'sensor';
  id: string;
  name: string;
  region: PERegion;
  active: boolean;
  origin?: string;
  sensorId: string;
  lastValue: number[];
  lastUpdated: number | null;
  lastWriteAt?: number | null;
  writeCount?: number;
  ttlMs: number;
}

// ── MQTT bridge surfaces ────────────────────────────────────────────────────

export interface MqttBridgeStatus {
  enabled: boolean;
  connected?: boolean;
  brokerUrl?: string;
  clientId?: string;
  mappings?: number;
  bridge?: {
    messagesReceived?: number;
    messagesMapped?: number;
    messagesRejected?: number;
    messagesUnmatched?: number;
    pushesTriggered?: number;
  };
}

export interface MqttMappingRule {
  id: string;
  topicFilter: string;
  sensorIdTemplate: string;
  region: { offset: number; length: number };
  extract: { type: string; pointer?: string; index?: number };
  normalize: { mode: string; min: number; max: number; scale: number; offset: number; clamp: boolean };
  ttlMs: number;
  qos: number;
  acceptRetained: boolean;
  pushMode: string;
  debounceMs: number;
  counters: {
    received: number;
    mapped: number;
    rejected: number;
    stale: number;
    lastMessageAtMs: number;
    lastError: string;
    lastErrorAtMs: number;
  };
}

export interface MqttMappingsResponse {
  enabled: boolean;
  mappings: MqttMappingRule[];
}

// ── Paging decisions (derived from /api/metrics) ────────────────────────────

export interface PagingDecision {
  runtime: string;
  ownerTeam: string;
  processStatus: string;
  ragStatusCode: string;
  machineId: string;
  count: number;
}

export interface PagingDecisionsResponse {
  decisions: PagingDecision[];
  total: number;
}

export type PESource = PETestSource | PESimulatedSource | PESensorSource;

// ── Health & runtime status (SURFACE_SPEC §Response Shape Conventions) ───────

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy' | string;
  timestamp: number;
  version?: string;
}

// ── Engine active sequences (/api/engine/active) ──────────────────────────────

export interface EngineActive {
  activeSequences: Array<{
    id: string;
    name: string;
    machineId?: string;
    currentVectorId?: string;
    lastMatchedAt?: number;
  }>;
  total: number;
}

// ── PE state (/api/pe/state) ──────────────────────────────────────────────────

export interface PEState {
  running: boolean;
  pushCount: number;
  lastPushAt: number | null;
  sourceCount: number;
  activeSources: number;
  dimension: number;
  pushIntervalMs?: number;
  mode?: string;
}

// ── PE integrations summary (/api/pe/integrations/status) ────────────────────

export interface PEIntegrationEntry {
  enabled: boolean;
  connected?: boolean;
  bridgeId?: string;
  tokenConfigured?: boolean;
}

export interface PEIntegrationsStatus {
  ollama?:     PEIntegrationEntry;
  openai?:     PEIntegrationEntry;
  acp?:        PEIntegrationEntry;
  healthkit?:  PEIntegrationEntry;
  carekit?:    PEIntegrationEntry;
  localai?:    PEIntegrationEntry;
  mqtt?:       PEIntegrationEntry;
  [key: string]: PEIntegrationEntry | undefined;
}

export interface PEA2AStatus {
  participation: 'active' | 'not-active' | string;
  enabled: boolean;
  reA2aVersion: string;
  a2aVersion: string;
  acsVersion: string;
  policyDigest?: string | null;
  policyError?: string | null;
  directory?: {
    path: string;
    agentCount: number;
    agents?: string[];
  };
  openSessions?: number;
  telemetry?: {
    dispatchesTotal: number;
    dispatchesDelivered: number;
    dispatchesParked: number;
    dispatchesFailed: number;
    ingressTotal: number;
    ingressCommitted: number;
    mcpCallsTotal: number;
  };
  agbom?: {
    reA2aVersion: string;
    a2aVersion: string;
    acsVersion: string;
    mcpWrapped: boolean;
    tlsProfile: string;
  };
  instanceUuid?: string;
}

export interface PEA2AAsk {
  askId: string;
  dispatchId: string;
  sessionId: string;
  hook: string;
  reason?: string;
  requestHash?: string | null;
  policyDigest?: string | null;
  preparer: string;
  status: 'pending' | 'approved' | 'denied' | string;
  approver?: string;
  resolvedAt?: number;
  resolutionReason?: string;
}

export interface PEA2AAsksResponse {
  asks: PEA2AAsk[];
}

export interface PEA2AResolveAskResponse {
  success: boolean;
  ask: PEA2AAsk;
}

// ── Multi-engine registry (/api/engines) ──────────────────────────────────

export interface EngineInstance {
  id: string;
  runtime: 'scala' | 'cpp' | 'lsp' | 'rust' | 'go' | string;
  re_url: string;
  pe_url: string;
  re_port: number;
  pe_port: number;
  pid_re: number | null;
  pid_pe: number | null;
  started_at: string;
  status: 'running' | 'stopped' | string;
  /** `follower` for a conformance follower (Rust, Go): it never votes (QUORUM_CONTRACT.md section 1). */
  role?: 'follower' | string;
}

/** One PE's frame starter (RealityEngine_CI#972), as GET /api/frame-starter reads it. */
export interface FrameStarterStatus {
  id: string;
  runtime: string;
  role: 'voter' | 'follower';
  supported: boolean;
  starter?: 'off' | 'self' | 'oracle' | 'delegate';
  oracle?: string | null;
  /** Which K-lines are framed: none unless selected (owner, 2026-12-04). */
  select?: Array<{ machine: string; sequence?: string }>;
  counts?: { started: number; resumed: number; closed: number; concurrences: number; divergences: number;
             undelivered: number; pending: number; errors: number };
  error?: string;
}

export interface EngineRegistry {
  instances: EngineInstance[];
  activeId: string | null;
}

// ── PE management types (full engine state for management view) ───────────────

export type PEMatchAlgorithm = 'gte' | 'equals';

export interface PEFullState {
  sources: PESource[];
  assembledVector: number[];
  globalStep: number;
  auto: { running: boolean; intervalMs: number };
  lastPush: number | null;
  matchAlgorithm: PEMatchAlgorithm;
  perceptionDimension: number;
}

export interface PEPushResult {
  success: boolean;
  step?: Record<string, unknown>;
  timestamp: number;
  globalStep: number;
  error?: string;
}

export interface PEPushLogEntry extends PEPushResult {
  id: string;
}

export interface PEBootstrapResult {
  created: number;
  skipped: number;
  machinesSeen: number;
  errors: string[];
  reasons?: {
    alreadyExisted: number;
    outOfRange: number;
    noSequences: number;
    outsideFilter: number;
  };
  vectorSize?: number;
}

/** Settings › AAuth verification (RealityEngine_CI AAUTH_PROFILE § 5.5). */
export interface AauthVerificationPolicy {
  signatureWindowSeconds: number;
  requireNonce: boolean;
  requireAlg: boolean;
}
export interface AauthVerifierState {
  name: string;
  url: string;
  state: 'applied' | 'stale';
  reported?: AauthVerificationPolicy;
  error?: string;
  checkedAt: string;
}
export interface AauthPolicyStatus {
  policy: AauthVerificationPolicy;
  bounds: { min: number; max: number };
  verifiers: AauthVerifierState[];
}
