// A2A v1.0 agents for workflow steps (ai-governance-regime GOV-R21, GOV-R27;
// localLangChainStack A13/A14 replacement path for localOpenClawStack).
//
// - Per-clone scoped assistant: created via POST /assistants bound to this
//   frame and template (and optional runtime-neutral behaviorId), invoked over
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
  behaviorId?: string;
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
  createAssistant(spec: A2AAssistantSpec): Promise<{ assistantId: string; version?: number }>;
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
      const data = r.data as { assistantId?: string; version?: number };
      return { assistantId: data.assistantId ?? spec.assistantId, version: data.version };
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
  /** Optional map from template machine ID (e.g. GOV01_impact-dossier-lifecycle) to runtime-neutral behavior ID. */
  behaviorMap?: Record<string, string>;
}

export class A2AAgent implements AgentDriver {
  readonly name = 'a2a';

  constructor(
    private readonly lifecycle: AgentLifecycle,
    private readonly a2a: A2AClient,
    private readonly opts: A2AAgentOptions = {}
  ) {}

  async dispatch(d: AgentDispatch): Promise<AgentResult> {
    // T15: refuse forbidden scopes before reading the frame or contacting the A2A service.
    assertAllowedAgentScopes(d.scopes);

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

    const assistantId = assistantIdForClone(d.clone.cloneId);
    const behaviorId = this.opts.behaviorMap?.[d.clone.templateId];
    const contextId = `re:ctx:frame:${d.frameId}:${d.continuationId}`;
    const extension: Record<string, unknown> = {
      profile: ['dispatch', 'frame'],
      dispatch: {
        instanceUuid: d.clone.engineId,
        dispatchId: `${d.clone.cloneId}:${d.continuationId}`,
        skill: behaviorId ?? 'respond'
      },
      context: { scope: 'frame', contextId },
      frame: {
        assetId: d.frameId,
        documents: frame.documents.map(({ uri, revision, sha256 }) => ({ uri, revision, sha256 })),
        continuation: { continuationId: d.continuationId, generation: 0 }
      }
    };

    // ── per-clone assistant: created for this step, always deleted on exit ──
    await this.a2a.createAssistant({
      assistantId,
      graphId: d.clone.templateId,
      frameId: d.frameId,
      capabilityScope: [...d.scopes],
      ...(behaviorId ? { behaviorId } : {}),
      metadata: { templateId: d.clone.templateId, cloneId: d.clone.cloneId, continuationId: d.continuationId }
    });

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
      task = await this.a2a.sendMessage({
        assistantId,
        capability: d.capability,
        contextId,
        text: prompt,
        extension
      });
      if (task.state !== 'TASK_STATE_COMPLETED' && task.state !== 'TASK_STATE_INPUT_REQUIRED') {
        throw new Error(`a2a task ${task.taskId || assistantId} ended in ${task.state}: ${task.text.slice(0, 300)}`);
      }
    } finally {
      await this.a2a.deleteAssistant(assistantId).catch(() => undefined);
    }

    // ── epilogue: record return via lifecycle (never writes PE vectors directly) ──
    const answer = firstJson(task.text);
    const returned = {
      agent: this.name,
      assistantId,
      ...(behaviorId ? { behaviorId } : {}),
      taskId: task.taskId,
      taskState: task.state,
      template: d.clone.templateId,
      clone: d.clone.cloneId,
      continuation: d.continuationId,
      action: frame.action ?? null,
      documents: documents.map(({ text: _t, ...rest }) => rest),
      response: task.text,
      answer
    };
    await this.lifecycle.writeReturn(d.frameId, d.capability, returned);
    // The lifecycle and reviewers decide approval; the agent never approves or resumes.
    return { requestReview: !frame.observed?.approved, returned };
  }
}
