// The localAI panel's client (RealityEngine_Manager#298): the backend's
// /api/localai-panel routes, never localAI itself.

import { createBoundHttp } from '../windowBinding';

const http = createBoundHttp({ timeout: 320_000, validateStatus: () => true });

export type Collection = 'localai_docs' | 'health_docs';
export const COLLECTIONS: Collection[] = ['localai_docs', 'health_docs'];

export interface SourceRow { source: string; chunks: number; seed: boolean | 'mixed'; ingestedAt: string | null }
export interface DocumentsResponse { collection: Collection; points: number; sources: SourceRow[] }
export interface InventoryRow { logical: string; kind: string; physical: string | null; model: string | null; dim: number | null; points: number | null; state: string; why: string | null }
export interface SeedResult { collection: string; expected: number; added: number; removed: number; kept: number; foreign: number }
export interface Overview {
  localai: string | null;
  status: {
    embedder: { model: string; dim: number };
    collections: InventoryRow[];
    error: string | null;
    seed: { enabled: boolean; directory: string; tag: string; last: { at: string; results: SeedResult[]; error: string | null } | null };
  } | null;
  statusError: string | null;
  agent: { model: string; tools: { name: string; description: string }[] } | null;
  agentError: string | null;
}
export interface InspectChunk { source: string; score: number; seed: boolean; text: string }
export interface DeleteResult { collection: string; source: string; deleted: number; seed: boolean; returnsOnRestart: boolean }
export interface ToolCall { name: string; args: Record<string, unknown>; result: string }
export interface AgentTurn { answer: string; tool_calls_made: number; tool_calls?: ToolCall[] }
export interface OpenClawAgent {
  id: string; name: string | null; model: string | null;
  machine: { id: string; name: string | null; domain: string | null } | null;
  idShortened: boolean; clone: boolean; loaded: boolean | null;
}
export interface OpenClawAgents {
  config: string;
  gateway: { url: string | null; asked: boolean; error: string | null; served: number | null };
  agents: OpenClawAgent[];
}

async function ok<T>(p: Promise<{ status: number; data: any }>): Promise<T> {
  const r = await p;
  if (r.status >= 400) throw new Error(r.data?.error ?? `HTTP ${r.status}`);
  return r.data as T;
}

/** A browser File as base64, for the JSON upload route. */
export async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export const localaiApi = {
  overview: () => ok<Overview>(http.get('/api/localai-panel')),
  documents: (collection: Collection) => ok<DocumentsResponse>(http.get('/api/localai-panel/documents', { params: { collection } })),
  addText: (collection: Collection, source: string, text: string) =>
    ok<{ ingested_chunks: number }>(http.post('/api/localai-panel/documents', { collection, source, text })),
  addFile: async (collection: Collection, file: File) =>
    ok<{ ingested_chunks: number }>(http.post('/api/localai-panel/documents/file',
      { collection, filename: file.name, contentBase64: await fileBase64(file) })),
  remove: (collection: Collection, source: string) =>
    ok<DeleteResult>(http.delete('/api/localai-panel/documents', { params: { collection, source } })),
  inspect: (collection: Collection, question: string, k: number) =>
    ok<{ chunks: InspectChunk[] }>(http.post('/api/localai-panel/inspect', { collection, question, k })),
  agentTurn: (message: string) => ok<AgentTurn>(http.post('/api/localai-panel/agent/turn', { message })),
  openclawAgents: () => ok<OpenClawAgents>(http.get('/api/localai-panel/openclaw/agents')),
};

/** What the panel says before removing a source (a default-corpus one returns). */
export function removeWarning(row: SourceRow, seedEnabled: boolean): string {
  const base = `Remove "${row.source}" (${row.chunks} chunk${row.chunks === 1 ? '' : 's'}) from the index?`;
  if (row.seed === false) return base;
  return `${base}\n\nIt is ${row.seed === 'mixed' ? 'partly ' : ''}from the default corpus (data/health/documents)` +
    (seedEnabled
      ? ': it returns at the next localAI start unless its file is removed from data/health/documents or RAG_SEED_ON_STARTUP=false.'
      : '. The seed is off, so it stays removed.');
}
