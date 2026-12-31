// Read-only Universe view API client (RealityEngine_Manager#393).
// Calls only GET /api/universe, GET /api/universe/:id/machines, and
// GET /api/universe/:id/perception through the Manager backend over lane TLS.

import { createBoundHttp } from '../windowBinding';

const http = createBoundHttp({ timeout: 30_000, validateStatus: () => true });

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

async function ok<T>(p: Promise<{ status: number; data: any }>): Promise<T> {
  const r = await p;
  if (r.status < 200 || r.status >= 300) {
    throw new Error(r.data?.error ?? `HTTP ${r.status}`);
  }
  return r.data as T;
}

export const universeApi = {
  overview: () => ok<UniverseOverviewResponse>(http.get('/api/universe')),
  machines: (id: string) =>
    ok<UniverseMachinesResponse>(http.get(`/api/universe/${encodeURIComponent(id)}/machines`)),
  perception: (id: string) =>
    ok<UniversePerceptionResponse>(http.get(`/api/universe/${encodeURIComponent(id)}/perception`)),
};
