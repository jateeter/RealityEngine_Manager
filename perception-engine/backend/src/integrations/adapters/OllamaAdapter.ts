/**
 * OllamaAdapter — local LLM provider, picked first because it's the
 * lowest-friction case: no secrets, no managed-agent runtime, no
 * webhooks.  The adapter:
 *
 *   1. Receives an envelope + dispatch record (from the pipeline).
 *   2. Builds a structured-output chat request asking the model to
 *      produce a JSON object that satisfies the source mapping's
 *      `extract` block.
 *   3. Calls either Ollama's native `/api/chat` or its OpenAI-compatible
 *      `/v1/chat/completions` endpoint (selectable via `apiMode`).
 *   4. Parses the JSON, applies extract + normalize from the mapping,
 *      and POSTs the numeric vector to `/api/integrations/completions`.
 *   5. Returns a {@link DispatchReceipt} so the pipeline can PATCH the
 *      ledger record with delivery metadata.
 *
 * Provider responses are validated before ingest so missing extract
 * pointers fail the dispatch instead of silently committing zeros.
 */

import axios from 'axios';
import type { AxiosInstance } from 'axios';

import {
  applyExtract, applyNormalize,
  evalJsonPointer,
  type ExtractSpec, type NormalizeSpec,
} from '../extractors.js';
import type { DispatchRecord } from '../../dispatch/types.js';
import type { IntegrationEntry } from '../types.js';
import type { TriggerEnvelope } from '../../triggers/types.js';
import type { AdapterDeps, DispatchReceipt, ProviderAdapter } from './types.js';

export type OllamaApiMode = 'native' | 'openai-compat';

export interface OllamaIntegrationCfg extends IntegrationEntry {
  kind: 'ollama';
  baseUrl?: string;
  model?: string;
  apiMode?: OllamaApiMode;
  /** Source-mapping id to commit completions through. */
  completionSourceMappingId?: string;
  sourceMappingId?: string;
  /** Optional system prompt override. */
  systemPrompt?: string;
  /** Outbound request timeout in ms.  Default: 60_000. */
  timeoutMs?: number;
  /** Override the chat path. */
  chatPath?: string;
  /** Force a fixed integration id (defaults to entry.id). */
  ollamaId?: string;
  /**
   * Send `format: 'json'` on the native API.  Default: true, except for
   * models Ollama refuses `format` for (see OLLAMA_NO_STRUCTURED_OUTPUT_MODELS).
   * The C++, LSP and Scala PEs take the same `formatJson` switch.
   */
  formatJson?: boolean;
}

/**
 * Model families Ollama refuses `format` for ("structured output is
 * unavailable").  The same list and rule are in the C++, LSP and Scala PEs:
 * all engines must send or omit `format` identically for a model
 * (RealityEngine_CI docs/OLLAMA_INTEGRATION.md, "Structured output").
 */
/**
 * The universe model, the canonical built-in Ollama default every runtime
 * shares (RealityEngine_CI#697, docs/OLLAMA_INTEGRATION.md § "Model default
 * and precedence"). One definition: server.ts imports it, and the adapter
 * falls back to it when an integration entry names no model (#309).
 */
export const DEFAULT_OLLAMA_MODEL = 'nemotron-3-nano:4b-mlx';

export const OLLAMA_NO_STRUCTURED_OUTPUT_MODELS: readonly string[] = ['nemotron-3-nano'];

export function ollamaSupportsStructuredOutput(model: string): boolean {
  return !OLLAMA_NO_STRUCTURED_OUTPUT_MODELS.includes(model.split(':')[0] ?? model);
}

/**
 * For a model Ollama will not constrain with `format`: the keys the mapping
 * requires, as plain words plus an example shape, appended to the system
 * prompt.  Built from the mapping's pointers in declaration order so the text
 * is byte-identical in the C++, LSP and Scala PEs (RealityEngine_CI
 * docs/OLLAMA_INTEGRATION.md, "Structured output"): the same model must see the
 * same prompt from every engine.
 */
export function completionContractPrompt(spec: ExtractSpec): string {
  const keys: string[] = [];
  for (const pointer of listExpectedFields(spec)) {
    const first = pointer.startsWith('/') ? pointer.slice(1).split('/', 1)[0] ?? '' : '';
    const key = first.replace(/~1/g, '/').replace(/~0/g, '~') || 'value';
    if (!keys.includes(key)) keys.push(key);
  }
  const lead = '\n\nRespond with ONLY one JSON object, with no prose and no markdown fences, that has exactly ';
  if (keys.length === 0) return lead + 'this key, an array of numbers: values. For example: {"values": [0]}';
  return lead + 'these keys, each a number or boolean: ' + keys.join(', ')
    + '. For example: {' + keys.map((k) => `"${k}": 0`).join(', ') + '}';
}

export interface OllamaAdapterOptions {
  /** Allow injecting a stub HTTP client in tests. */
  http?: AxiosInstance;
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are a Reality Engine Critical-Event-Sequence (CES) responder.',
  'You will receive a CES terminal-event envelope as JSON.',
  'Reply with ONE JSON object only — no prose, no markdown fences.',
  'The shape of the JSON object must match the "schemaHint" the user supplies.',
  'When a field expects a confidence, return a number in [0, 1].',
  'When a field expects a boolean, return true or false.',
  'When uncertain, prefer conservative values (zero/false).',
].join(' ');

export class OllamaAdapter implements ProviderAdapter {
  public readonly kind = 'ollama';
  public readonly id?: string;

  private readonly http: AxiosInstance;
  private now: () => number;
  private cfg!: OllamaIntegrationCfg;
  private deps!: AdapterDeps;

  constructor(opts: OllamaAdapterOptions = {}) {
    this.http = opts.http ?? axios.create();
    this.now = Date.now;
  }

  async init(cfg: IntegrationEntry, deps: AdapterDeps): Promise<void> {
    this.cfg = cfg as OllamaIntegrationCfg;
    this.deps = deps;
    // Inject a now() if provided through deps (handy for deterministic latency in tests).
    if (deps.now) this.now = deps.now;
    (this as { id?: string }).id = cfg.id;
  }

  async dispatch(envelope: TriggerEnvelope, _record: DispatchRecord): Promise<DispatchReceipt> {
    const t0 = this.now();
    const mappingId = resolveCompletionSourceMappingId(this.cfg);
    const mapping = mappingId
      ? this.deps.registry.sourceMappingIndex.get(mappingId)
      : undefined;

    const extract = (mapping?.extract ?? { type: 'passthrough' as const }) as ExtractSpec;
    const normalize = mapping?.normalize as NormalizeSpec | undefined;
    const expectedFields = listExpectedFields(extract);

    const userPayload = {
      schemaHint: buildSchemaHint(extract, expectedFields),
      envelope,
    };

    const baseUrl = (this.cfg.baseUrl ?? 'http://localhost:11434').replace(/\/$/, '');
    const model = this.cfg.model ?? DEFAULT_OLLAMA_MODEL;
    const apiMode: OllamaApiMode = this.cfg.apiMode ?? 'native';
    const supportsStructured = ollamaSupportsStructuredOutput(model);
    const sendFormat = this.cfg.formatJson ?? supportsStructured;
    // No `format` to constrain the reply: say what it must contain, in the prompt.
    const systemPrompt = (this.cfg.systemPrompt ?? DEFAULT_SYSTEM_PROMPT)
      + (apiMode === 'native' && !sendFormat ? completionContractPrompt(extract) : '');
    const timeoutMs = this.cfg.timeoutMs ?? 60_000;

    let parsed: unknown;
    let externalRunId: string | undefined;
    let modelUsed = model;
    try {
      if (apiMode === 'openai-compat') {
        const url = baseUrl + (this.cfg.chatPath ?? '/v1/chat/completions');
        const resp = await this.http.post(url, {
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
          response_format: { type: 'json_object' },
          stream: false,
        }, { timeout: timeoutMs });
        externalRunId = typeof resp.data?.id === 'string' ? resp.data.id : undefined;
        modelUsed = typeof resp.data?.model === 'string' ? resp.data.model : model;
        const content = resp.data?.choices?.[0]?.message?.content ?? '';
        parsed = parseJsonOrThrow(content);
      } else {
        const url = baseUrl + (this.cfg.chatPath ?? '/api/chat');
        const resp = await this.http.post(url, {
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
          ...(sendFormat ? { format: 'json' } : {}),
          // Reasoning adds nothing to filling in named fields and made replies slower and
          // less reliable on the models that cannot take `format` (nemotron-3-nano: 8/8
          // valid at 0.4 s with thinking off, 6/8 at 2-8 s on).
          ...(supportsStructured ? {} : { think: false }),
          stream: false,
        }, { timeout: timeoutMs });
        externalRunId = typeof resp.data?.created_at === 'string'
          ? `ollama-${resp.data.created_at}`
          : undefined;
        modelUsed = typeof resp.data?.model === 'string' ? resp.data.model : model;
        const content = resp.data?.message?.content ?? '';
        parsed = parseJsonOrThrow(content);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        provider: 'ollama', adapter: 'ollama',
        latencyMs: this.now() - t0,
        status: 'failed',
        error: `ollama call failed: ${message}`,
        metadata: { model, apiMode },
      };
    }

    // Apply extract + normalize so the post body always carries the
    // numeric vector the source mapping expects, even when the model
    // emits string-typed numbers.
    let values: number[];
    try {
      const extractDoc = normalizePassthroughPayload(parsed, extract);
      validateParsedForExtract(extractDoc, extract);
      values = applyNormalize(applyExtract(extractDoc, extract), normalize);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        provider: 'ollama', adapter: 'ollama',
        latencyMs: this.now() - t0,
        status: 'failed',
        error: `extract/normalize failed: ${message}`,
        externalRunId,
        metadata: { model: modelUsed, apiMode, parsed },
      };
    }

    // POST to /api/integrations/completions.  Wire-compatible with the
    // Phase-1 ingest contract and the C++ implementation.
    const completionBody = {
      provider: 'ollama',
      agent: envelope.dispatch.agent || this.cfg.id || 'ollama',
      correlationId: envelope.correlationId,
      envelopeId: envelope.envelopeId,
      sourceMappingId: mappingId || undefined,
      values,
      metadata: { model: modelUsed, apiMode, externalRunId, parsed },
    };
    try {
      const resp = await this.http.post(this.deps.completionUrl, completionBody, { timeout: timeoutMs });
      if (resp.status < 200 || resp.status >= 300) {
        return {
          provider: 'ollama', adapter: 'ollama',
          latencyMs: this.now() - t0,
          status: 'failed',
          error: `completion ingest non-2xx: ${resp.status}`,
          externalRunId,
          metadata: { model: modelUsed, apiMode },
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        provider: 'ollama', adapter: 'ollama',
        latencyMs: this.now() - t0,
        status: 'failed',
        error: `completion ingest failed: ${message}`,
        externalRunId,
        metadata: { model: modelUsed, apiMode },
      };
    }

    return {
      provider: 'ollama', adapter: 'ollama',
      latencyMs: this.now() - t0,
      status: 'sent',
      externalRunId,
      metadata: { model: modelUsed, apiMode, cells: values.length },
    };
  }

  async shutdown(): Promise<void> { /* no-op */ }
}

// ── helpers ────────────────────────────────────────────────────────────

function parseJsonOrThrow(text: unknown): unknown {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('empty model response');
  }
  // Be tolerant of accidental markdown fences (some Ollama models still emit them).
  const stripped = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  return JSON.parse(stripped);
}

function resolveCompletionSourceMappingId(cfg: OllamaIntegrationCfg): string {
  const raw = cfg as Record<string, unknown>;
  return stringField(raw['completionSourceMappingId'])
    ?? stringField(raw['sourceMappingId'])
    ?? '';
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Enumerate the fields the model should populate, derived from the extract spec. */
function listExpectedFields(spec: ExtractSpec): string[] {
  if (spec.type === 'passthrough') return [];
  if ('pointers' in spec) return spec.pointers.slice();
  return [spec.pointer];
}

/**
 * Compact schema hint that we drop into the user message so the model
 * knows what to produce.  Avoids re-stating the full JSON Schema for
 * smaller models that perform worse on long contexts.
 */
function buildSchemaHint(spec: ExtractSpec, fields: string[]): unknown {
  if (spec.type === 'passthrough') {
    return { type: 'object', properties: { values: { type: 'array', items: { type: 'number' } } }, required: ['values'] };
  }
  return {
    type: 'object',
    extractMode: 'json-pointer',
    expectedPointers: fields,
    note: 'Return one numeric / boolean leaf per pointer above.',
  };
}

function normalizePassthroughPayload(parsed: unknown, spec: ExtractSpec): unknown {
  if (
    spec.type === 'passthrough'
    && parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && Array.isArray((parsed as { values?: unknown }).values)
  ) {
    return (parsed as { values: unknown[] }).values;
  }
  return parsed;
}

function validateParsedForExtract(parsed: unknown, spec: ExtractSpec): void {
  if (spec.type === 'passthrough') {
    if (!Array.isArray(parsed)) throw new Error('passthrough response must be a JSON array or {values:number[]}');
    for (const value of parsed) {
      if (!isFiniteScalar(value)) throw new Error('passthrough response contains a non-finite value');
    }
    return;
  }

  const pointers = 'pointers' in spec ? spec.pointers : [spec.pointer];
  for (const pointer of pointers) {
    const value = evalJsonPointer(parsed, pointer);
    if (value === undefined) throw new Error(`missing required JSON pointer: ${pointer}`);
    if (Array.isArray(value)) {
      if (!value.every(isFiniteScalar)) throw new Error(`JSON pointer ${pointer} contains a non-finite value`);
    } else if (!isFiniteScalar(value)) {
      throw new Error(`JSON pointer ${pointer} resolved to a non-finite value`);
    }
  }
}

function isFiniteScalar(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.trim() !== '' && Number.isFinite(Number(value));
  return false;
}
