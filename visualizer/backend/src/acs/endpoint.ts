import { readFileSync } from 'node:fs';
import {
  AcsAuditChain,
  constantTimeHexEqual,
  deriveAcsSessionKey,
  generateMasterKey,
  sha256Jcs,
  signAcsEnvelope,
  type ContextEntry,
} from './crypto.js';
import { extractKlineRef, mapAcsHookToIsre } from './isre-hooks.js';
import {
  AcsDispositionEngine,
  type AcsAskRecord,
  type AcsDecisionProposal,
  type AcsNormalizedDecision,
  type AskResolutionResult,
} from './dispositions.js';
import { askRequestS256, type AskLedger, type AskReview } from './ask-review.js';
import { AcsReplayGuard } from './replay.js';

export const ACS_VERSION = '0.1.5';

/** §17.1 ACS JSON-RPC 2.0 Error Code Registry. */
export const ACS_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_HANDSHAKEN: -32001,
  REPLAY_DETECTED: -32002,
  TIMESTAMP_OUT_OF_WINDOW: -32003,
  STARTUP_REFUSED: -32004,
  POLICY_UNAVAILABLE: -32005,
  EVALUATION_FAILED: -32006,
  UNSUPPORTED_VERSION: -32007,
  UNAUTHORIZED: -32008,
} as const;

export const ACS_SUPPORTED_HOOKS = new Set<string>([
  'steps/sessionStart',
  'steps/agentTrigger',
  'steps/userMessage',
  'steps/turnStart',
  'steps/toolCallRequest',
  'steps/toolCallResult',
  'steps/agentResponse',
  'steps/knowledgeRetrieval',
  'steps/memoryContextRetrieval',
  'steps/memoryStore',
  'steps/preCompact',
  'steps/postCompact',
  'steps/subagentStart',
  'steps/subagentStop',
  'steps/skillRegister',
  'steps/skillLoad',
  'steps/skillUnload',
  'steps/turnEnd',
  'steps/sessionEnd',
  'agbom/snapshot',
  'agbom/changed',
  'protocols/MCP/initialize',
  'protocols/MCP/resources/list',
  'protocols/MCP/resources/read',
  'protocols/MCP/prompts/list',
  'protocols/MCP/prompts/get',
  // The MCP admission proxy consults the Guardian on every method it admits;
  // ACS 0.1.5's MCP list omits the base protocol's notifications/initialized
  // and ping, and tools/list (RealityEngine_CI#1175).
  'protocols/MCP/notifications/initialized',
  'protocols/MCP/ping',
  'protocols/MCP/tools/list',
  'protocols/MCP/tools/call',
  'protocols/MCP/notifications/resources/updated',
  'protocols/MCP/notifications/progress',
]);

export interface TimeoutConfig {
  decision_timeout_ms: number;
  handshake_timeout_ms: number;
  on_decision_failure: 'deny';
}

export interface SessionState {
  sessionId: string;
  agentId: string;
  sessionKey: Buffer;
  timeoutConfig: TimeoutConfig;
  auditChain: AcsAuditChain;
  handshakenAt: number;
}

export interface HookEvalContext {
  hook: string;
  sessionId: string;
  agentId: string;
  requestId: string;
  timeoutConfig: TimeoutConfig;
  params: Record<string, unknown>;
}

export type HookEvaluator = (
  ctx: HookEvalContext,
) => Promise<AcsDecisionProposal> | AcsDecisionProposal;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolveMasterKeyFromEnv(): Buffer | null {
  const keyFile = (process.env['RE_ACS_MASTER_KEY_FILE'] ?? '').trim();
  const raw = keyFile ? readFileSync(keyFile, 'utf8').trim() : (process.env['RE_ACS_MASTER_KEY'] ?? '').trim();
  if (!raw) return null;
  if (/^[0-9a-f]{64,}$/i.test(raw) && raw.length % 2 === 0) {
    return Buffer.from(raw, 'hex');
  }
  return Buffer.from(raw, 'utf8');
}

function defaultFailClosedEvaluator(ctx: HookEvalContext): AcsDecisionProposal {
  const payload = isPlainObject(ctx.params['payload']) ? ctx.params['payload'] : {};
  if (payload['requiresApproval'] === true) {
    return {
      disposition: 'ask',
      reason: 'requires-distinct-approver',
      reason_code: 'requires_approval',
      preparer: typeof payload['preparer'] === 'string' ? payload['preparer'] : ctx.agentId,
    };
  }
  const reqDisp = payload['requestedDisposition'];
  if (reqDisp === 'modify') {
    return { disposition: 'modify', reason: 'agent requested modify' };
  }
  if (reqDisp === 'defer') {
    return {
      disposition: 'defer',
      reason: 'agent requested defer',
      requested_defer_ms:
        typeof payload['deferMs'] === 'number' ? payload['deferMs'] : undefined,
    };
  }
  if (reqDisp === 'deny') {
    return { disposition: 'deny', reason: 'policy denied', reason_code: 'policy_denied' };
  }
  return {
    disposition: 'deny',
    reason: 'No ACS vote orchestrator or policy evaluator configured (fail-closed default-deny)',
    reason_code: 'no_evaluator_configured',
  };
}

export interface AcsGuardianOptions {
  guardianId?: string;
  masterKey?: Buffer;
  ready?: boolean;
  startupError?: string;
  policyDigest?: string;
  defaultDecisionTimeoutMs?: number;
  defaultHandshakeTimeoutMs?: number;
  skewWindowMs?: number;
  sessionExposureBudgetMs?: number;
  requireIncomingSignature?: boolean;
  evaluator?: HookEvaluator;
  now?: () => number;
  /** Where asks persist across restarts (RealityEngine_CI#1187). */
  askLedger?: AskLedger | null;
  /** The lifecycle review that decides asks (localAssetStorageStack#77); without it Manager's own route does (#473). */
  askReview?: AskReview | null;
}

/** The envelope fields of a hook call; what remains, or `payload` when the caller sends one, is the request. */
const ENVELOPE_FIELDS = new Set(['acs_version', 'request_id', 'timestamp', 'nonce', 'signature', 'metadata', 'ask_id']);
export function hookRequestOf(params: Record<string, unknown>): unknown {
  if ('payload' in params) return params['payload'];
  return Object.fromEntries(Object.entries(params).filter(([k]) => !ENVELOPE_FIELDS.has(k)));
}

type AskAdmission =
  | { ok: true; approver: string }
  | { ok: false; reasonCode: string; reason: string };

/**
 * OWASP ACS v0.1.5 Guardian JSON-RPC 2.0 Endpoint (#385, #386, #387, #388).
 */
export class AcsGuardianEndpoint {
  readonly guardianId: string;
  readonly policyDigest: string;
  readonly defaultDecisionTimeoutMs: number;
  readonly defaultHandshakeTimeoutMs: number;
  private readonly masterKey: Buffer;
  private ready: boolean;
  private startupError: string | null;
  private readonly replayGuard: AcsReplayGuard;
  private readonly dispositions: AcsDispositionEngine;
  private readonly askReview: AskReview | null;
  private readonly askLedgerFile: string | null;
  private readonly admitting = new Set<string>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly requireIncomingSignature: boolean;
  private evaluator: HookEvaluator;
  private orchestratorStatusProvider: (() => Record<string, unknown>) | null = null;
  private readonly now: () => number;
  private clockCounter = 0;

  constructor(options: AcsGuardianOptions = {}) {
    this.guardianId = options.guardianId ?? 're-acs-guardian-01';
    this.masterKey = options.masterKey ?? resolveMasterKeyFromEnv() ?? generateMasterKey();
    this.ready = options.ready ?? this.masterKey.length > 0;
    this.startupError = options.startupError ?? (this.masterKey.length === 0 ? 'Missing master key' : null);
    this.policyDigest = options.policyDigest ?? sha256Jcs({ policyVersion: 'acs-v0.1.5-default' });
    this.defaultDecisionTimeoutMs = Math.max(100, options.defaultDecisionTimeoutMs ?? 5_000);
    this.defaultHandshakeTimeoutMs = Math.max(100, options.defaultHandshakeTimeoutMs ?? 5_000);
    this.now = options.now ?? (() => Date.now());
    this.replayGuard = new AcsReplayGuard({
      skewWindowMs: options.skewWindowMs ?? 30_000,
      now: this.now,
    });
    this.askReview = options.askReview ?? null;
    this.askLedgerFile = options.askLedger?.file ?? null;
    const dispositionOptions = {
      defaultSessionExposureBudgetMs: options.sessionExposureBudgetMs ?? 60_000,
      now: this.now,
      lifecycleReview: this.askReview !== null,
    };
    try {
      this.dispositions = new AcsDispositionEngine({ ...dispositionOptions, ledger: options.askLedger ?? null });
    } catch (err) {
      // A ledger that does not verify: refuse, rather than forget what was pending.
      this.dispositions = new AcsDispositionEngine(dispositionOptions);
      this.ready = false;
      this.startupError = `ACS ask ledger refused: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.requireIncomingSignature = options.requireIncomingSignature ?? false;
    this.evaluator = options.evaluator ?? defaultFailClosedEvaluator;
  }

  setReady(ready: boolean, reason?: string): void {
    this.ready = ready;
    this.startupError = ready ? null : reason ?? 'Guardian startup refused';
  }

  setEvaluator(evaluator: HookEvaluator): void {
    this.evaluator = evaluator;
  }

  setOrchestratorStatusProvider(provider: (() => Record<string, unknown>) | null): void {
    this.orchestratorStatusProvider = provider;
  }

  isReady(): boolean {
    return this.ready;
  }

  sessionKeyFor(sessionId: string): Buffer {
    return deriveAcsSessionKey(this.masterKey, sessionId);
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  statusJson(): Record<string, unknown> {
    return {
      ready: this.ready,
      startup_posture: 'refuse',
      on_decision_failure: 'deny',
      ...(this.startupError ? { startup_error: this.startupError } : {}),
      acs_version: ACS_VERSION,
      guardian_id: this.guardianId,
      policy_digest: this.policyDigest,
      active_sessions: this.sessions.size,
      pending_asks: this.dispositions.listAsks('pending').length,
      // Where asks persist and who decides them (RealityEngine_CI#1187).
      ask_ledger: this.askLedgerFile,
      ask_review: this.askReview ? { host: 'lifecycle', url: this.askReview.where } : { host: 'local' },
      ...(this.orchestratorStatusProvider ? { orchestrator: this.orchestratorStatusProvider() } : {}),
      error_codes: ACS_ERROR_CODES,
    };
  }

  listAsks(statusFilter?: string): { asks: AcsAskRecord[] } {
    return { asks: this.dispositions.listAsks(statusFilter) };
  }

  /** Registers with the lifecycle every pending ask it has not acknowledged (at start, and after each new ask). */
  async registerPendingAsks(): Promise<{ registered: number; failed: string[] }> {
    const review = this.askReview;
    if (!review) return { registered: 0, failed: [] };
    let registered = 0;
    const failed: string[] = [];
    for (const rec of this.dispositions.unregistered()) {
      try {
        await review.register({ askId: rec.askId, hook: rec.hook, preparer: rec.preparer,
          requestS256: rec.requestS256 ?? '', reason: rec.reason });
        this.dispositions.markRegistered(rec.askId);
        registered += 1;
      } catch (err) {
        failed.push(`${rec.askId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { registered, failed };
  }

  /**
   * A retried call naming an ask is admitted only when that ask was approved
   * for this very call (same requestS256, hook, session and caller) and not
   * used before (RealityEngine_CI#1187). Under the lifecycle review the approval
   * is its `ask-decided` receipt, verified with its /keys; otherwise Manager's
   * own approval (#473).
   */
  private async admitAsk(askId: string, call: { sessionId: string; hook: string; agentId: string; requestS256: string }): Promise<AskAdmission> {
    const refuse = (reasonCode: string, reason: string): AskAdmission => ({ ok: false, reasonCode, reason });
    const rec = this.dispositions.getAsk(askId);
    if (!rec) return refuse('ask_unknown', `Ask '${askId}' is unknown`);
    if (rec.consumedAt !== undefined) return refuse('ask_already_used', `Ask '${askId}' already admitted its call`);
    if (rec.hook !== call.hook || rec.sessionId !== call.sessionId || rec.preparer !== call.agentId) {
      return refuse('ask_scope_mismatch', `Ask '${askId}' was raised for another hook, session or caller`);
    }
    if (!rec.requestS256 || rec.requestS256 !== call.requestS256) {
      return refuse('ask_request_mismatch', `Ask '${askId}' was raised for a different request (requestS256)`);
    }
    if (this.admitting.has(askId)) return refuse('ask_already_used', `Ask '${askId}' is being admitted by another call`);
    this.admitting.add(askId);
    try {
      if (rec.review === 'lifecycle') {
        if (!this.askReview) return refuse('ask_review_unavailable', 'The lifecycle review is not configured');
        let receipt;
        try {
          receipt = await this.askReview.decision(askId);
        } catch (err) {
          return refuse('ask_review_unavailable', `Lifecycle review unavailable (fail-closed): ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!receipt) return refuse('ask_pending', `Ask '${askId}' is still pending review`);
        if (receipt.type !== 'ask-decided' || receipt.askId !== askId || receipt.requestS256 !== rec.requestS256) {
          return refuse('ask_receipt_mismatch', `The lifecycle receipt for '${askId}' does not bind this ask and request`);
        }
        if (receipt.approver === rec.preparer) return refuse('ask_receipt_mismatch', 'The receipt names the preparer as approver');
        this.dispositions.recordLifecycleDecision(askId, receipt.decision, receipt.approver, receipt.id);
        if (receipt.decision !== 'approve') return refuse('ask_denied', `Ask '${askId}' was denied by ${receipt.approver}`);
      } else if (rec.status !== 'approved') {
        return refuse(rec.status === 'denied' ? 'ask_denied' : 'ask_pending', `Ask '${askId}' is ${rec.status}`);
      }
      if (!this.dispositions.consume(askId)) return refuse('ask_already_used', `Ask '${askId}' already admitted its call`);
      return { ok: true, approver: this.dispositions.getAsk(askId)?.approver ?? '' };
    } finally {
      this.admitting.delete(askId);
    }
  }

  resolveAsk(
    askId: string,
    body: { decision?: unknown; approver?: unknown; reason?: unknown },
  ): AskResolutionResult {
    return this.dispositions.resolveAsk(askId, body);
  }

  sessionAuditEntries(sessionId: string) {
    return this.sessions.get(sessionId)?.auditChain.entries() ?? [];
  }

  getAuditBundle(sessionId: string): {
    sessionId: string;
    headHash: string;
    count: number;
    verified: boolean;
    errors: string[];
    entries: readonly ContextEntry[];
  } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const bundle = session.auditChain.exportBundle();
    const errors = session.auditChain.verify(session.sessionKey);
    return {
      sessionId,
      ...bundle,
      verified: errors.length === 0,
      errors,
    };
  }

  private signingKeyForParams(params: unknown): Buffer {
    const meta = isPlainObject(params) && isPlainObject(params['metadata'])
      ? params['metadata']
      : {};
    const sid =
      (isPlainObject(params) && typeof params['session_id'] === 'string' && params['session_id']) ||
      (typeof meta['session_id'] === 'string' && meta['session_id']) ||
      '__unauthenticated__';
    return this.sessions.get(sid)?.sessionKey ?? this.sessionKeyFor(sid);
  }

  private signedError(
    signingKey: Buffer,
    id: unknown,
    code: number,
    message: string,
    reasonCode?: string,
  ): Record<string, unknown> {
    return signAcsEnvelope(signingKey, {
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code,
        message,
        ...(reasonCode ? { data: { reason_code: reasonCode } } : {}),
      },
    });
  }

  async handleRawJson(raw: string): Promise<Record<string, unknown>> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return this.signedError(
        this.sessionKeyFor('__parse_error__'),
        null,
        ACS_ERROR_CODES.PARSE_ERROR,
        'Parse error: invalid JSON',
      );
    }
    return this.handleRpc(parsed);
  }

  async handleRpc(body: unknown): Promise<Record<string, unknown>> {
    if (!isPlainObject(body)) {
      return this.signedError(
        this.sessionKeyFor('__invalid_request__'),
        null,
        ACS_ERROR_CODES.INVALID_REQUEST,
        'Invalid Request: JSON object expected',
      );
    }
    const id = 'id' in body ? body['id'] : null;
    const params = body['params'];
    const signingKey = this.signingKeyForParams(params);

    if (!this.ready) {
      return this.signedError(
        signingKey,
        id,
        ACS_ERROR_CODES.STARTUP_REFUSED,
        this.startupError ?? 'Guardian refused startup (fail-closed)',
        'startup_refused',
      );
    }

    const method = typeof body['method'] === 'string' ? body['method'] : '';
    if (body['jsonrpc'] !== '2.0' || !method) {
      return this.signedError(
        signingKey,
        id,
        ACS_ERROR_CODES.INVALID_REQUEST,
        "Invalid Request: expected jsonrpc '2.0' and method",
      );
    }

    // §13 system/ping: liveness check, never audited, signed per D-039.
    if (method === 'system/ping') {
      return signAcsEnvelope(signingKey, {
        jsonrpc: '2.0',
        id,
        result: {
          ok: true,
          acs_version: ACS_VERSION,
          guardian_id: this.guardianId,
          timestamp: this.now(),
        },
      });
    }

    if (!isPlainObject(params)) {
      return this.signedError(
        signingKey,
        id,
        ACS_ERROR_CODES.INVALID_PARAMS,
        'params object is required',
      );
    }

    if (method === 'handshake/hello') {
      return this.handleHandshakeHello(id, params);
    }

    if (!ACS_SUPPORTED_HOOKS.has(method)) {
      return this.signedError(
        signingKey,
        id,
        ACS_ERROR_CODES.METHOD_NOT_FOUND,
        `Method not found: ${method}`,
      );
    }

    return this.handleHookCall(id, method, params);
  }

  private handleHandshakeHello(
    id: unknown,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const fallbackKey = this.signingKeyForParams(params);
    const ver = typeof params['acs_version'] === 'string' ? params['acs_version'] : '';
    if (ver !== ACS_VERSION) {
      return this.signedError(
        fallbackKey,
        id,
        ACS_ERROR_CODES.UNSUPPORTED_VERSION,
        `Unsupported acs_version '${ver}'; expected '${ACS_VERSION}'`,
      );
    }
    const sessionId = typeof params['session_id'] === 'string' ? params['session_id'].trim() : '';
    const agentId = typeof params['agent_id'] === 'string' ? params['agent_id'].trim() : '';
    if (!sessionId || !agentId) {
      return this.signedError(
        fallbackKey,
        id,
        ACS_ERROR_CODES.INVALID_PARAMS,
        'session_id and agent_id are required for handshake/hello',
      );
    }

    const reqTc = isPlainObject(params['timeout_config']) ? params['timeout_config'] : {};
    const requestedDecisionMs =
      typeof reqTc['decision_timeout_ms'] === 'number' && reqTc['decision_timeout_ms'] > 0
        ? Math.min(reqTc['decision_timeout_ms'], this.defaultDecisionTimeoutMs)
        : this.defaultDecisionTimeoutMs;
    const requestedHandshakeMs =
      typeof reqTc['handshake_timeout_ms'] === 'number' && reqTc['handshake_timeout_ms'] > 0
        ? Math.min(reqTc['handshake_timeout_ms'], this.defaultHandshakeTimeoutMs)
        : this.defaultHandshakeTimeoutMs;

    const timeoutConfig: TimeoutConfig = {
      decision_timeout_ms: requestedDecisionMs,
      handshake_timeout_ms: requestedHandshakeMs,
      on_decision_failure: 'deny',
    };

    const sessionKey = this.sessionKeyFor(sessionId);
    const state: SessionState = {
      sessionId,
      agentId,
      sessionKey,
      timeoutConfig,
      auditChain: this.sessions.get(sessionId)?.auditChain ?? new AcsAuditChain(),
      handshakenAt: this.now(),
    };
    this.sessions.set(sessionId, state);

    return signAcsEnvelope(sessionKey, {
      jsonrpc: '2.0',
      id,
      result: {
        server_hello: {
          acs_version: ACS_VERSION,
          guardian_id: this.guardianId,
          session_id: sessionId,
          agent_id: agentId,
          profiles: ['ACS-Core', 'Audit', 'Signing'],
          timeout_config: timeoutConfig,
          startup_posture: 'refuse',
          policy_digest: this.policyDigest,
          chain_hash: state.auditChain.headHash(),
        },
      },
    });
  }

  private async handleHookCall(
    id: unknown,
    hook: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const metadata = isPlainObject(params['metadata']) ? params['metadata'] : {};
    const sessionId = typeof metadata['session_id'] === 'string' ? metadata['session_id'] : '';
    const agentId = typeof metadata['agent_id'] === 'string' ? metadata['agent_id'] : '';
    const requestId = typeof params['request_id'] === 'string' ? params['request_id'] : '';
    const nonce = typeof params['nonce'] === 'string' ? params['nonce'] : undefined;
    const acsVersion = typeof params['acs_version'] === 'string' ? params['acs_version'] : '';

    const unauthKey = this.sessionKeyFor(sessionId || '__unauthenticated__');
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      return this.signedError(
        unauthKey,
        id,
        ACS_ERROR_CODES.NOT_HANDSHAKEN,
        `Session '${sessionId}' has not completed handshake/hello`,
        'not_handshaken',
      );
    }

    if (acsVersion !== ACS_VERSION) {
      return this.signedError(
        session.sessionKey,
        id,
        ACS_ERROR_CODES.UNSUPPORTED_VERSION,
        `Unsupported acs_version '${acsVersion}'; expected '${ACS_VERSION}'`,
      );
    }

    if (!requestId || !agentId) {
      return this.signedError(
        session.sessionKey,
        id,
        ACS_ERROR_CODES.INVALID_PARAMS,
        'request_id and metadata.agent_id are required',
      );
    }

    if (this.requireIncomingSignature) {
      const incomingSig = typeof params['signature'] === 'string' ? params['signature'] : '';
      const unsignedParams: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(params)) {
        if (k !== 'signature' && v !== undefined) unsignedParams[k] = v;
      }
      const expected = sha256Jcs(unsignedParams);
      void expected;
      // Optional caller HMAC verification when requireIncomingSignature is enabled.
      const mac = signAcsEnvelope(session.sessionKey, unsignedParams).signature;
      if (!constantTimeHexEqual(incomingSig, mac)) {
        return this.signedError(
          session.sessionKey,
          id,
          ACS_ERROR_CODES.UNAUTHORIZED,
          'Invalid request HMAC signature',
          'unauthorized',
        );
      }
    }

    const replayOutcome = this.replayGuard.checkAndRecord({
      sessionId,
      requestId,
      nonce,
      timestamp: params['timestamp'],
    });
    if (!replayOutcome.ok) {
      return this.signedError(
        session.sessionKey,
        id,
        replayOutcome.code === 'REPLAY_DETECTED'
          ? ACS_ERROR_CODES.REPLAY_DETECTED
          : ACS_ERROR_CODES.TIMESTAMP_OUT_OF_WINDOW,
        replayOutcome.reason,
        replayOutcome.code.toLowerCase(),
      );
    }

    const requestHash = sha256Jcs(params);
    const isreMapping = mapAcsHookToIsre(hook, params, sessionId, agentId);
    const klineRef = extractKlineRef(params, sessionId, requestHash, this.guardianId);
    let proposal: AcsDecisionProposal;
    if (
      isreMapping.isreKind === 'source_verify_fold' &&
      isreMapping.sourceVerification &&
      !isreMapping.sourceVerification.verified
    ) {
      proposal = {
        disposition: 'deny',
        reason: 'toolCallResult source verification failed before fold',
        reason_code: 'source_verification_failed',
      };
    } else {
      try {
        const timeoutMs = session.timeoutConfig.decision_timeout_ms;
        const evalPromise = Promise.resolve(
          this.evaluator({
            hook,
            sessionId,
            agentId,
            requestId,
            timeoutConfig: session.timeoutConfig,
            params,
          }),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('decision_timeout')), timeoutMs);
        });
        try {
          proposal = await Promise.race([evalPromise, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (err) {
        // Fail-closed per on_decision_failure: deny
        proposal = {
          disposition: 'deny',
          reason: `Fail-closed deny on evaluation failure: ${err instanceof Error ? err.message : String(err)}`,
          reason_code: 'evaluation_failed',
        };
      }
    }

    // An ask binds to the call (RealityEngine_CI#1187). A retry naming an ask
    // stands in for a new ask only when that ask was approved for this call.
    const requestS256 = askRequestS256(hook, hookRequestOf(params), agentId);
    const retryAskId = typeof params['ask_id'] === 'string' ? params['ask_id'] : '';
    let normalized: AcsNormalizedDecision;
    if (proposal.disposition === 'ask' && retryAskId) {
      const admission = await this.admitAsk(retryAskId, { sessionId, hook, agentId, requestS256 });
      normalized = admission.ok
        ? { disposition: 'allow', reason: `approved by ${admission.approver} (ask ${retryAskId})`, reason_code: 'ask_approved', ask_id: retryAskId }
        : { disposition: 'deny', reason: admission.reason, reason_code: admission.reasonCode, ask_id: retryAskId };
    } else {
      normalized = this.dispositions.apply(sessionId, requestId, hook, proposal, agentId, { requestS256 });
      if (normalized.disposition === 'ask') await this.registerPendingAsks();
    }
    const seqClock = ++this.clockCounter;
    const clock = { instance: this.guardianId, lamport: seqClock, step: seqClock };
    const auditEntry = session.auditChain.append(session.sessionKey, {
      requestHash,
      hook,
      disposition: normalized.disposition,
      reason: normalized.reason,
      policyDigest: this.policyDigest,
      clock,
      klineRef,
      entry: {
        request_id: requestId,
        agent_id: agentId,
        reason_code: normalized.reason_code,
        isre_mapping: isreMapping,
        kline_ref: klineRef,
        ...(normalized.ask_id ? { ask_id: normalized.ask_id } : {}),
        ...(normalized.resolution_timeout_ms !== undefined
          ? { resolution_timeout_ms: normalized.resolution_timeout_ms, timeout_decision: 'deny' }
          : {}),
      },
    });

    return signAcsEnvelope(session.sessionKey, {
      jsonrpc: '2.0',
      id,
      result: {
        disposition: normalized.disposition,
        reason: normalized.reason,
        reason_code: normalized.reason_code,
        ...(normalized.ask_id ? { ask_id: normalized.ask_id } : {}),
        ...(normalized.resolution_timeout_ms !== undefined
          ? {
              resolution_timeout_ms: normalized.resolution_timeout_ms,
              timeout_decision: normalized.timeout_decision,
              remaining_exposure_budget_ms: normalized.remaining_exposure_budget_ms,
            }
          : {}),
        chain_hash: auditEntry.chainHash,
        request_hash: auditEntry.requestHash,
        policy_digest: this.policyDigest,
        isre_mapping: isreMapping,
        kline_ref: klineRef,
        audit: auditEntry,
      },
    });
  }
}
