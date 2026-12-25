// A2A v1.0 agents for workflow steps (ai-governance-regime GOV-R21, GOV-R27;
// localLangChainStack A13/A14 replacement path for localOpenClawStack).
//
// - Per-clone scoped assistant: created via POST /assistants bound to this
//   frame and template, with the clone's own machine (its behavior is derived
//   from it, RealityEngine_CI#841), invoked over
//   POST /assistants/:id/a2a with A2A-Version: 1.0, A2A-Extensions: re-a2a-v0.1
//   and Authorization: Bearer <step-capability>, and always deleted via
//   DELETE /assistants/:id in finally so checkpoints and threads are purged.
// - T15 fail-closed scope guard: refuses any scope outside task-scoped frame
//   and pod capabilities (never approval, resume, disposition or facts).
// - Extension hygiene: the capability token goes ONLY in the Authorization
//   header, never in message text or re-a2a-v0.1 metadata.
import { createHash, randomUUID } from 'crypto';
import type { AxiosInstance } from 'axios';
import type { AgentDispatch, AgentDriver, AgentLifecycle, AgentResult } from './agents.js';
import { firstJson } from './openclaw.js';

export const RE_A2A_EXTENSION_URI =
  'https://github.com/jateeter/RealityEngine_CI/blob/re-a2a-v0.1/docs/A2A_FRAMEWORK_SPEC.md';

/** Task-scoped capabilities an A2A step agent may ever hold (T15: never approve, resume or facts). */
export const ALLOWED_A2A_SCOPES = new Set(['frame:read', 'frame:return', 'pod:read', 'pod:write']);

const MAX_DOCUMENT_CHARS = 20_000;

export interface A2AAssistantSpec {
  assistantId: string;
  graphId: string;
  frameId: string;
  capabilityScope: string[];
  /** The clone as its engine serves it; localLangChainStack derives the assistant's behavior from it. */
  machine: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface A2AMessageRequest {
  assistantId: string;
  capability: string;
  contextId: string;
  text: string;
  extension: Record<string, unknown>;
}

export interface A2ATaskResult {
  taskId: string;
  state: string;
  text: string;
  artifacts?: unknown[];
}

/** Client boundary for localLangChainStack's per-assistant A2A v1.0 API. */
export interface A2AClient {
  createAssistant(spec: A2AAssistantSpec): Promise<{ assistantId: string; version?: number; behaviorId?: string }>;
  sendMessage(req: A2AMessageRequest): Promise<A2ATaskResult>;
  deleteAssistant(assistantId: string): Promise<void>;
}

/** Sanitize a cloneId into a URL-safe localLangChainStack assistantId. */
export function assistantIdForClone(cloneId: string): string {
  const safe = cloneId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe || `clone-${randomUUID()}`;
}

/** Enforce T15: an A2A agent may only receive task-scoped capabilities, never approval/resume/facts. */
export function assertAllowedAgentScopes(scopes: string[]): void {
  const forbidden = scopes.filter((s) => !ALLOWED_A2A_SCOPES.has(s));
  if (forbidden.length > 0) {
    throw new Error(`T15 refusal: forbidden agent capability scope(s): ${forbidden.join(', ')}`);
  }
}

function extractTaskText(task: Record<string, unknown>): string {
  const chunks: string[] = [];
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
  for (const art of artifacts) {
    const parts = Array.isArray((art as { parts?: unknown[] })?.parts) ? (art as { parts: unknown[] }).parts : [];
    for (const part of parts) {
      const text = (part as { text?: unknown })?.text;
      if (typeof text === 'string' && text.length > 0) chunks.push(text);
    }
  }
  if (chunks.length > 0) return chunks.join('\n');
  const statusMsg = (task.status as { message?: { parts?: { text?: string }[] } } | undefined)?.message;
  for (const part of statusMsg?.parts ?? []) {
    if (typeof part.text === 'string' && part.text.length > 0) chunks.push(part.text);
  }
  return chunks.join('\n');
}

export function httpA2AClient(baseUrl: string, client: AxiosInstance, timeoutMs = 300_000): A2AClient {
  const url = (p: string) => new URL(p, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).href;
  const keep = { validateStatus: () => true };
  return {
    async createAssistant(spec) {
      const r = await client.post(url('assistants'), spec, { ...keep, timeout: 30_000 });
      if (r.status !== 201 && r.status !== 200) {
        throw new Error(`a2a createAssistant ${spec.assistantId}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
      }
      const data = r.data as { assistantId?: string; version?: number; behaviorId?: string };
      return { assistantId: data.assistantId ?? spec.assistantId, version: data.version, behaviorId: data.behaviorId };
    },
    async sendMessage(req) {
      const rpcId = randomUUID();
      const body = {
        jsonrpc: '2.0',
        id: rpcId,
        method: 'SendMessage',
        params: {
          message: {
            messageId: randomUUID(),
            role: 'ROLE_USER',
            contextId: req.contextId,
            parts: [{ text: req.text }],
            metadata: { [RE_A2A_EXTENSION_URI]: req.extension }
          },
          configuration: {}
        }
      };
      const r = await client.post(url(`assistants/${encodeURIComponent(req.assistantId)}/a2a`), body, {
        ...keep,
        timeout: timeoutMs,
        headers: {
          'a2a-version': '1.0',
          'a2a-extensions': RE_A2A_EXTENSION_URI,
          authorization: `Bearer ${req.capability}`
        }
      });
      if (r.status !== 200) {
        throw new Error(`a2a SendMessage ${req.assistantId}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
      }
      const data = r.data as { error?: { code?: number; message?: string }; result?: { task?: Record<string, unknown> } };
      if (data.error) {
        throw new Error(`a2a SendMessage error ${data.error.code ?? ''}: ${data.error.message ?? 'unknown'}`.trim());
      }
      const task = data.result?.task;
      if (!task || typeof task !== 'object') {
        throw new Error(`a2a SendMessage ${req.assistantId}: response missing result.task`);
      }
      const state = String((task.status as { state?: string } | undefined)?.state ?? 'TASK_STATE_UNSPECIFIED');
      return {
        taskId: String(task.id ?? ''),
        state,
        text: extractTaskText(task),
        artifacts: Array.isArray(task.artifacts) ? task.artifacts : []
      };
    },
    async deleteAssistant(assistantId) {
      const r = await client.delete(url(`assistants/${encodeURIComponent(assistantId)}`), { ...keep, timeout: 30_000 });
      if (r.status !== 200 && r.status !== 404) {
        throw new Error(`a2a deleteAssistant ${assistantId}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
      }
    }
  };
}

export interface A2AAgentOptions {
  /** The clone as its engine serves it (GET /api/machines/:cloneId): its behavior is derived from it. */
  machineOf: (engineId: string, cloneId: string) => Promise<Record<string, unknown>>;
  /** The engine instance's UUID, from the instance registry (re-a2a-v0.1 § 6.3 dispatch.instanceUuid). */
  instanceUuidOf: (engineId: string) => string | undefined;
}

/** RFC 8785-style canonical JSON for the § 6.4 echo comparison: sorted keys, ECMAScript numbers. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

/** The agent's § 6.4 return: the data part of the task's `return` artifact. */
export function returnPart(artifacts: unknown[] | undefined): Record<string, unknown> | null {
  for (const art of artifacts ?? []) {
    for (const part of ((art as { parts?: unknown[] })?.parts ?? [])) {
      const data = (part as { data?: unknown })?.data;
      if (data && typeof data === 'object' && typeof (data as { outcome?: unknown }).outcome === 'string') {
        return data as Record<string, unknown>;
      }
    }
  }
  return null;
}

/**
 * A workflow step's agent over A2A (RealityEngine_CI#841): the step the
 * instantiation component runs on a clone, dispatched to localLangChainStack.
 *
 * - The clone's agent is derived from the clone itself: the driver reads the
 *   clone from its engine and hands it to `POST /assistants`, where the
 *   behavior is derived (localLangChainStack derive.py), as OpenClaw's clone
 *   agent is a copy of its template's. Nothing names a behavior.
 * - The message carries re-a2a-v0.1's frame profile (§ 6.3): the engine
 *   instance's UUID, the clone's envelope as the dispatch id, and the frame
 *   and continuation copied from the lifecycle, generation included.
 * - The reply is the § 6.4 return. Its echo must equal what was sent, or the
 *   step fails; `fail` fails the step; `park` asks for review. The return is
 *   written to the frame, which carries it back to the engines as a Source.
 */
export class A2AAgent implements AgentDriver {
  readonly name = 'a2a';

  constructor(
    private readonly lifecycle: AgentLifecycle,
    private readonly a2a: A2AClient,
    private readonly opts: A2AAgentOptions
  ) {}

  async dispatch(d: AgentDispatch): Promise<AgentResult> {
    // T15: refuse forbidden scopes before reading the frame or contacting the A2A service.
    assertAllowedAgentScopes(d.scopes);
    const instanceUuid = this.opts.instanceUuidOf(d.clone.engineId);
    if (!instanceUuid) throw new Error(`engine instance ${d.clone.engineId} has no instance_uuid in the instance registry`);

    // ── prologue: read the frame and pinned documents with the step capability ──
    const frame = await this.lifecycle.frame(d.frameId, d.capability);
    const documents: { uri: string; revision: string; sha256: string; matchesPin: boolean; bytes: number; text: string }[] = [];
    if (d.scopes.includes('pod:read')) {
      for (const doc of frame.documents) {
        const bytes = await this.lifecycle.readDocument(doc.uri, d.capability);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        documents.push({
          uri: doc.uri,
          revision: doc.revision,
          sha256,
          matchesPin: sha256 === doc.sha256,
          bytes: bytes.length,
          text: bytes.toString('utf8').slice(0, MAX_DOCUMENT_CHARS)
        });
      }
    }
    const machine = await this.opts.machineOf(d.clone.engineId, d.clone.cloneId);

    const assistantId = assistantIdForClone(d.clone.cloneId);
    const contextId = `re:ctx:frame:${d.frameId}:${d.continuationId}`;
    const pinned = frame.documents.map(({ uri, revision, sha256 }) => ({ uri, revision, sha256 }));
    const continuation = { continuationId: d.continuationId, generation: d.generation };

    // ── the clone's assistant: derived from the clone, always deleted on exit ──
    const created = await this.a2a.createAssistant({
      assistantId,
      graphId: d.clone.templateId,
      frameId: d.frameId,
      capabilityScope: [...d.scopes],
      machine,
      metadata: { templateId: d.clone.templateId, cloneId: d.clone.cloneId, continuationId: d.continuationId }
    });
    const behaviorId = created.behaviorId;
    if (!behaviorId) throw new Error(`a2a createAssistant ${assistantId}: no behavior was derived from the clone`);
    const extension: Record<string, unknown> = {
      profile: ['dispatch', 'frame'],
      dispatch: {
        instanceUuid,
        dispatchId: d.clone.envelopeId,
        envelopeId: d.clone.envelopeId,
        machineId: d.clone.cloneId,
        skill: behaviorId
      },
      context: { scope: 'frame', contextId },
      frame: {
        assetId: d.frameId,
        documents: pinned,
        ...(frame.action !== undefined && frame.action !== null ? { action: frame.action } : {}),
        continuation
      }
    };

    let task: A2ATaskResult;
    try {
      const prompt = JSON.stringify({
        frame: d.frameId,
        template: d.clone.templateId,
        clone: d.clone.cloneId,
        continuation: d.continuationId,
        action: frame.action ?? null,
        documents: documents.map(({ uri, revision, text }) => ({ uri, revision, text }))
      });
      task = await this.a2a.sendMessage({ assistantId, capability: d.capability, contextId, text: prompt, extension });
    } finally {
      await this.a2a.deleteAssistant(assistantId).catch(() => undefined);
    }
    if (task.state !== 'TASK_STATE_COMPLETED' && task.state !== 'TASK_STATE_INPUT_REQUIRED') {
      throw new Error(`a2a task ${task.taskId || assistantId} ended in ${task.state}: ${task.text.slice(0, 300)}`);
    }

    // ── the § 6.4 return, its echo checked against what was sent ──
    const part = returnPart(task.artifacts);
    if (!part) throw new Error(`a2a task ${task.taskId}: no re-a2a-v0.1 § 6.4 return in its artifacts`);
    const sentEcho = { assetId: d.frameId, continuationId: d.continuationId, generation: d.generation, documents: pinned };
    if (canonical(part.echo) !== canonical(sentEcho)) {
      throw new Error(`a2a task ${task.taskId}: the return's echo is not the frame identity sent (§ 6.4, V-X4)`);
    }
    if (part.outcome === 'fail') throw new Error(`a2a task ${task.taskId}: the agent failed the step: ${String(part.reason ?? 'no reason')}`);
    if (part.outcome !== 'return' && part.outcome !== 'park') throw new Error(`a2a task ${task.taskId}: unknown outcome ${String(part.outcome)}`);

    // ── epilogue: record the return via the lifecycle (never writes PE vectors directly) ──
    const returned = {
      agent: this.name,
      assistantId,
      behaviorId,
      taskId: task.taskId,
      taskState: task.state,
      template: d.clone.templateId,
      clone: d.clone.cloneId,
      continuation: d.continuationId,
      action: frame.action ?? null,
      documents: documents.map(({ text: _t, ...rest }) => rest),
      outcome: part.outcome,
      return: part.return ?? null,
      values: part.values ?? {},
      response: task.text,
      answer: firstJson(task.text)
    };
    await this.lifecycle.writeReturn(d.frameId, d.capability, returned);
    // The lifecycle and reviewers decide approval; the agent never approves or resumes.
    return { requestReview: part.outcome === 'park' || !frame.observed?.approved, returned };
  }
}
