/**
 * RealityEngine A2A Framework v0.1 (`re-a2a-v0.1`, A2A `1.0.1`, OWASP ACS `0.1.5`).
 *
 * Non-voting TypeScript PE implementation aligned 1:1 with the 3 voting PEs
 * (RealityEngine_CPP, RealityEngine_LSP, RealityEngine_Scala) and
 * `RealityEngine_CI/conformance/a2a/harness/{jcs.py,policy_eval.py}`.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { agentFor as laneAgentFor } from '../laneTls.js';

export const RE_A2A_VERSION = 're-a2a-v0.1';
export const A2A_VERSION = '1.0.1';
export const ACS_VERSION = '0.1.5';
export const POLICY_VERSION = 're-a2a-policy-v0.1';
export const RE_EXTENSION_URI =
  'https://github.com/jateeter/RealityEngine_CI/blob/re-a2a-v0.1/docs/A2A_FRAMEWORK_SPEC.md';
export const GENESIS_PREV_HASH = '0'.repeat(64);

const FORBIDDEN_POLICY_FIELDS = new Set([
  'triggerConfig',
  'severity',
  'paging',
  'runbook',
  'sla',
  'slaSeconds',
]);

const VALID_OPS = new Set(['eq', 'ne', 'in', 'notIn', 'prefix', 'exists', 'absent']);

const HOOK_ALLOWED_DISPOSITIONS: Record<string, Set<string>> = {
  'steps/sessionStart': new Set(['allow', 'deny']),
  'steps/agentTrigger': new Set(['allow', 'deny', 'ask', 'defer']),
  'steps/userMessage': new Set(['allow', 'deny', 'modify', 'ask']),
  'steps/turnStart': new Set(['allow', 'deny', 'ask', 'defer']),
  'steps/toolCallRequest': new Set(['allow', 'deny', 'modify', 'ask', 'defer']),
  'steps/toolCallResult': new Set(['allow', 'deny']),
  'steps/agentResponse': new Set(['allow', 'deny']),
  'steps/memoryStore': new Set(['allow', 'deny']),
  'steps/turnEnd': new Set(['allow']),
  'steps/sessionEnd': new Set(['allow']),
  'protocols/MCP/initialize': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/resources/list': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/resources/read': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/prompts/list': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/prompts/get': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/notifications/resources/updated': new Set(['allow', 'deny', 'ask']),
  'protocols/MCP/notifications/progress': new Set(['allow', 'deny', 'ask']),
};

const IMMUTABLE_MODIFY_PREFIXES = new Set([
  'values',
  'sourceMappingId',
  'region',
  'ttl',
  'ttlMs',
  'target',
  'extension',
]);

const MUTABLE_MODIFY_PREFIXES = new Set(['prompt', 'metadata', 'toolArgs']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ── RFC 8785 JCS & K8 Crypto / Audit Chain ─────────────────────────────────

export function jcs(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JCS does not permit non-finite numbers');
    return Object.is(value, -0) || value === 0 ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((x) => jcs(x)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // JS `<` / `>` compares UTF-16 code units, matching RFC 8785 §3.2.3.
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Raw(bytes: Buffer | string): Buffer {
  return createHash('sha256').update(bytes).digest();
}

export function sha256Jcs(value: unknown): string {
  return createHash('sha256').update(jcs(value), 'utf8').digest('hex');
}

export function hmacSha256Raw(key: Buffer, msg: Buffer | string): Buffer {
  return createHmac('sha256', key).update(msg).digest();
}

export function hmacSha256Jcs(key: Buffer, value: unknown): string {
  return createHmac('sha256', key).update(jcs(value), 'utf8').digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  const al = Buffer.from((a ?? '').toLowerCase(), 'ascii');
  const bl = Buffer.from((b ?? '').toLowerCase(), 'ascii');
  return al.length === bl.length && timingSafeEqual(al, bl);
}

export function hkdfSha256(
  ikm: Buffer,
  info: Buffer | string,
  length = 32,
  salt?: Buffer,
): Buffer {
  const actualSalt = salt && salt.length > 0 ? salt : Buffer.alloc(32, 0);
  const prk = hmacSha256Raw(actualSalt, ikm);
  const infoBuf = typeof info === 'string' ? Buffer.from(info, 'utf8') : info;
  const blocks: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    prev = hmacSha256Raw(prk, Buffer.concat([prev, infoBuf, Buffer.from([counter])]));
    blocks.push(prev);
    total += prev.length;
    counter += 1;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

export function deriveSessionKey(masterKey: Buffer, sessionId: string): Buffer {
  return hkdfSha256(masterKey, `${RE_A2A_VERSION}:session:${sessionId}`, 32);
}

export function signInstanceVerdict(
  instanceKey: Buffer,
  votePayload: Record<string, unknown>,
): string {
  const canonical = {
    voteId: votePayload['voteId'] ?? null,
    instanceUuid: votePayload['instanceUuid'] ?? null,
    corpusDigest: votePayload['corpusDigest'] ?? null,
    contextDigest: votePayload['contextDigest'] ?? null,
    verdict: votePayload['verdict'] ?? null,
    chainHash: votePayload['chainHash'] ?? null,
  };
  return hmacSha256Jcs(instanceKey, canonical);
}

export function verifyInstanceVerdict(
  instanceKey: Buffer,
  votePayload: Record<string, unknown>,
  sigHex: string,
): boolean {
  return constantTimeHexEqual(signInstanceVerdict(instanceKey, votePayload), sigHex);
}

export interface AuditEntry extends Record<string, unknown> {
  seq: number;
  prevHash: string;
  requestHash: string;
  hook: string;
  disposition: string;
  reason: string;
  policyDigest: string;
  klineRef: unknown;
  clock: unknown;
  entry: Record<string, unknown>;
  chainHash: string;
  signature?: string;
}

export function buildAuditChain(
  steps: Array<Record<string, unknown>>,
  sessionKey?: Buffer,
): AuditEntry[] {
  let prev = GENESIS_PREV_HASH;
  return steps.map((step, seq) => {
    const reqHash = sha256Jcs(step['requestPayload'] ?? {});
    const entryVal = isPlainObject(step['entry']) ? step['entry'] : {};
    const record = {
      seq,
      prevHash: prev,
      requestHash: reqHash,
      hook: String(step['hook'] ?? ''),
      disposition: String(step['disposition'] ?? ''),
      reason: String(step['reason'] ?? ''),
      policyDigest: String(step['policyDigest'] ?? ''),
      klineRef: step['klineRef'] ?? null,
      clock: step['clock'] ?? {},
      entry: entryVal,
    };
    const chainHash = sha256Jcs(record);
    const full: AuditEntry = { ...record, chainHash };
    if (sessionKey) {
      full.signature = hmacSha256Jcs(sessionKey, record);
    }
    prev = chainHash;
    return full;
  });
}

export function verifyAuditChain(
  entries: Array<Record<string, unknown>>,
  sessionKey?: Buffer,
): string[] {
  const errors: string[] = [];
  let expectedPrev = GENESIS_PREV_HASH;
  const coreKeys = [
    'seq',
    'prevHash',
    'requestHash',
    'hook',
    'disposition',
    'reason',
    'policyDigest',
    'klineRef',
    'clock',
    'entry',
  ];
  entries.forEach((item, idx) => {
    if (item['seq'] !== idx) errors.push(`entry[${idx}]: seq mismatch`);
    if (item['prevHash'] !== expectedPrev) errors.push(`entry[${idx}]: prevHash mismatch`);
    const core: Record<string, unknown> = {};
    for (const k of coreKeys) {
      if (k in item) core[k] = item[k];
    }
    const computed = sha256Jcs(core);
    if (item['chainHash'] !== computed) errors.push(`entry[${idx}]: chainHash mismatch`);
    if (sessionKey) {
      const sig = String(item['signature'] ?? '');
      const expectedSig = hmacSha256Jcs(sessionKey, core);
      if (!constantTimeHexEqual(sig, expectedSig)) {
        errors.push(`entry[${idx}]: invalid HMAC signature`);
      }
    }
    expectedPrev = computed;
  });
  return errors;
}

// ── K7 Governance Policy Evaluator ─────────────────────────────────────────

function rootSegment(dotted: string): string {
  const dot = dotted.indexOf('.');
  return dot < 0 ? dotted : dotted.slice(0, dot);
}

function validatePredicate(node: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(node) || Object.keys(node).length === 0) {
    errors.push(`${path}: predicate must be a non-empty object`);
    return;
  }
  if ('all' in node) {
    if (!Array.isArray(node['all'])) errors.push(`${path}.all: must be a list`);
    else node['all'].forEach((ch, i) => validatePredicate(ch, `${path}.all[${i}]`, errors));
    return;
  }
  if ('any' in node) {
    if (!Array.isArray(node['any'])) errors.push(`${path}.any: must be a list`);
    else node['any'].forEach((ch, i) => validatePredicate(ch, `${path}.any[${i}]`, errors));
    return;
  }
  if ('not' in node) {
    validatePredicate(node['not'], `${path}.not`, errors);
    return;
  }
  const field = typeof node['field'] === 'string' ? node['field'] : '';
  const op = typeof node['op'] === 'string' ? node['op'] : '';
  if (!field) {
    errors.push(`${path}.field: missing string field`);
    return;
  }
  if (FORBIDDEN_POLICY_FIELDS.has(rootSegment(field))) {
    errors.push(`${path}: forbidden policy field '${field}'`);
  }
  if (!VALID_OPS.has(op)) {
    errors.push(`${path}.op: invalid operator '${op}'`);
  }
}

export function validatePolicy(
  policy: unknown,
  allowRuntimeModifyCheck = false,
): string[] {
  const errors: string[] = [];
  if (!isPlainObject(policy)) return ['policy document must be a JSON object'];
  if (policy['policyVersion'] !== POLICY_VERSION) {
    errors.push(`policyVersion must equal '${POLICY_VERSION}'`);
  }
  const def = policy['default'];
  if (!isPlainObject(def)) {
    errors.push("missing mandatory 'default' block");
  } else {
    const dDisp = def['disposition'];
    if (dDisp !== 'allow' && dDisp !== 'deny') {
      errors.push("default.disposition must be 'allow' or 'deny'");
    }
  }
  const rules = policy['rules'];
  if (!Array.isArray(rules)) {
    errors.push("'rules' must be a list");
    return errors;
  }
  rules.forEach((rule, idx) => {
    const prefix = `rules[${idx}]`;
    if (!isPlainObject(rule)) {
      errors.push(`${prefix}: rule must be an object`);
      return;
    }
    const hook = typeof rule['hook'] === 'string' ? rule['hook'] : '';
    const allowed = HOOK_ALLOWED_DISPOSITIONS[hook];
    if (!allowed) errors.push(`${prefix}.hook: unknown hook '${hook}'`);
    validatePredicate(rule['when'], `${prefix}.when`, errors);
    const then = rule['then'];
    if (!isPlainObject(then)) {
      errors.push(`${prefix}.then: must be an object`);
      return;
    }
    const disp = typeof then['disposition'] === 'string' ? then['disposition'] : '';
    if (allowed && !allowed.has(disp)) {
      if (!(allowRuntimeModifyCheck && disp === 'modify')) {
        errors.push(`${prefix}.then.disposition: '${disp}' not allowed on '${hook}'`);
      }
    }
    if (disp === 'modify' && !allowRuntimeModifyCheck && Array.isArray(then['redact'])) {
      for (const rpRaw of then['redact']) {
        const rp = String(rpRaw ?? '');
        const root = rootSegment(rp);
        if (IMMUTABLE_MODIFY_PREFIXES.has(root) || !MUTABLE_MODIFY_PREFIXES.has(root)) {
          errors.push(`${prefix}.then.redact: path '${rp}' violates modify invariance`);
        }
      }
    }
  });
  return errors;
}

export function policyDigest(policy: unknown): string {
  return sha256Jcs(policy);
}

function lookupPath(payload: unknown, dotted: string): [boolean, unknown] {
  let cur: unknown = payload;
  for (const part of dotted.split('.')) {
    if (!isPlainObject(cur) || !(part in cur)) return [false, undefined];
    cur = cur[part];
  }
  return [true, cur];
}

function evalPredicate(pred: unknown, payload: unknown): boolean {
  if (!isPlainObject(pred)) throw new Error('predicate must be object');
  if ('all' in pred) {
    if (!Array.isArray(pred['all'])) throw new Error('all must be array');
    return pred['all'].every((ch) => evalPredicate(ch, payload));
  }
  if ('any' in pred) {
    if (!Array.isArray(pred['any'])) throw new Error('any must be array');
    return pred['any'].some((ch) => evalPredicate(ch, payload));
  }
  if ('not' in pred) {
    return !evalPredicate(pred['not'], payload);
  }
  const field = String(pred['field'] ?? '');
  if (FORBIDDEN_POLICY_FIELDS.has(rootSegment(field))) {
    throw new Error(`Forbidden field '${field}'`);
  }
  const op = String(pred['op'] ?? '');
  const [found, val] = lookupPath(payload, field);
  if (op === 'exists') return found;
  if (op === 'absent') return !found;
  if (!found) return false;
  const target = pred['value'] ?? null;
  if (op === 'eq') return jcs(val) === jcs(target);
  if (op === 'ne') return jcs(val) !== jcs(target);
  if (op === 'in') return Array.isArray(target) && target.some((it) => jcs(it) === jcs(val));
  if (op === 'notIn') return Array.isArray(target) && target.every((it) => jcs(it) !== jcs(val));
  if (op === 'prefix') {
    return typeof val === 'string' && typeof target === 'string' && val.startsWith(target);
  }
  throw new Error(`Unsupported operator: '${op}'`);
}

function redactPath(payload: Record<string, unknown>, dotted: string): void {
  const parts = dotted.split('.');
  let cur: Record<string, unknown> = payload;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (!isPlainObject(next)) return;
    cur = next;
  }
  const last = parts[parts.length - 1];
  if (last in cur) cur[last] = '[REDACTED]';
}

export interface ReplayCache {
  requestIds: Set<string>;
  nonces: Set<string>;
}

export function createReplayCache(): ReplayCache {
  return { requestIds: new Set<string>(), nonces: new Set<string>() };
}

export interface EvalResult {
  decision: Record<string, unknown>;
  effectivePayload: Record<string, unknown>;
}

function makeDenyRecord(
  hook: string,
  reason: string,
  digest: string,
  requestId: string,
  sessionId: string,
  clock: Record<string, unknown>,
): Record<string, unknown> {
  return {
    hook,
    disposition: 'deny',
    reason,
    policyDigest: digest,
    requestId,
    sessionId,
    clock,
  };
}

export function evaluatePolicy(
  policy: Record<string, unknown> | null | undefined,
  hook: string,
  payload: Record<string, unknown>,
  opts: {
    clock?: Record<string, unknown>;
    replayCache?: ReplayCache;
    nowMs?: number;
    skewMs?: number;
    deferMaxMs?: number;
    simulateError?: string;
  } = {},
): EvalResult {
  const effectiveClock = opts.clock ?? { instance: 'test-instance', lamport: 1, step: 0 };
  const skewMs = opts.skewMs ?? 30_000;
  const deferMaxMs = opts.deferMaxMs ?? 86_400_000;
  const reqObj = isPlainObject(payload['request']) ? payload['request'] : {};
  const reqSrc = Object.keys(reqObj).length > 0 ? reqObj : payload;
  const requestId =
    (typeof reqSrc['requestId'] === 'string' && reqSrc['requestId']) ||
    (typeof payload['requestId'] === 'string' && payload['requestId']) ||
    'missing-request-id';
  const sessionId =
    (typeof reqSrc['sessionId'] === 'string' && reqSrc['sessionId']) ||
    (typeof payload['sessionId'] === 'string' && payload['sessionId']) ||
    'missing-session-id';
  const effectivePayload = structuredClone(payload);

  if (!policy) {
    return {
      decision: makeDenyRecord(
        hook,
        'missing_policy_fail_closed',
        GENESIS_PREV_HASH,
        requestId,
        sessionId,
        effectiveClock,
      ),
      effectivePayload,
    };
  }

  const digest = policyDigest(policy);
  if (opts.simulateError) {
    return {
      decision: makeDenyRecord(hook, opts.simulateError, digest, requestId, sessionId, effectiveClock),
      effectivePayload,
    };
  }

  if (validatePolicy(policy, true).length > 0) {
    return {
      decision: makeDenyRecord(
        hook,
        'invalid_policy_fail_closed',
        digest,
        requestId,
        sessionId,
        effectiveClock,
      ),
      effectivePayload,
    };
  }

  if (opts.replayCache) {
    const nonce = typeof reqSrc['nonce'] === 'string' ? reqSrc['nonce'] : '';
    const tsMs = typeof reqSrc['timestampMs'] === 'number' ? reqSrc['timestampMs'] : undefined;
    if (opts.nowMs !== undefined && tsMs !== undefined && Math.abs(opts.nowMs - tsMs) > skewMs) {
      return {
        decision: makeDenyRecord(hook, 'clock_skew', digest, requestId, sessionId, effectiveClock),
        effectivePayload,
      };
    }
    const reqKey = `${sessionId}:${requestId}`;
    const nonceKey = `${sessionId}:${nonce}`;
    if (
      opts.replayCache.requestIds.has(reqKey) ||
      (nonce.length > 0 && opts.replayCache.nonces.has(nonceKey))
    ) {
      return {
        decision: makeDenyRecord(hook, 'replay_detected', digest, requestId, sessionId, effectiveClock),
        effectivePayload,
      };
    }
    opts.replayCache.requestIds.add(reqKey);
    if (nonce.length > 0) opts.replayCache.nonces.add(nonceKey);
  }

  let matchedThen: Record<string, unknown> | null = null;
  try {
    const rules = Array.isArray(policy['rules']) ? policy['rules'] : [];
    for (const rule of rules) {
      if (!isPlainObject(rule) || rule['hook'] !== hook) continue;
      if (evalPredicate(rule['when'], effectivePayload)) {
        matchedThen = isPlainObject(rule['then']) ? rule['then'] : null;
        break;
      }
    }
  } catch {
    return {
      decision: makeDenyRecord(
        hook,
        'evaluation_error_fail_closed',
        digest,
        requestId,
        sessionId,
        effectiveClock,
      ),
      effectivePayload,
    };
  }

  const defBlock = isPlainObject(policy['default']) ? policy['default'] : { disposition: 'deny', reason: '' };
  const decisionSrc = matchedThen ?? defBlock;
  const disposition = String(decisionSrc['disposition'] ?? 'deny');
  const reason = String(decisionSrc['reason'] ?? '');

  const allowed = HOOK_ALLOWED_DISPOSITIONS[hook];
  if (disposition === 'modify') {
    if (!allowed || !allowed.has('modify')) {
      return {
        decision: makeDenyRecord(hook, 'modify_unsupported', digest, requestId, sessionId, effectiveClock),
        effectivePayload,
      };
    }
    if (Array.isArray(decisionSrc['redact'])) {
      for (const rpRaw of decisionSrc['redact']) {
        const rp = String(rpRaw ?? '');
        const root = rootSegment(rp);
        if (IMMUTABLE_MODIFY_PREFIXES.has(root) || !MUTABLE_MODIFY_PREFIXES.has(root)) {
          return {
            decision: makeDenyRecord(
              hook,
              'modify_immutable_field_refused',
              digest,
              requestId,
              sessionId,
              effectiveClock,
            ),
            effectivePayload,
          };
        }
        redactPath(effectivePayload, rp);
      }
    }
  }

  const rec: Record<string, unknown> = {
    hook,
    disposition,
    reason,
    policyDigest: digest,
    requestId,
    sessionId,
    clock: effectiveClock,
  };
  if (disposition === 'defer') {
    const rawDefer = typeof decisionSrc['deferMs'] === 'number' ? decisionSrc['deferMs'] : deferMaxMs;
    rec['deferMs'] = Math.min(rawDefer, deferMaxMs);
  }
  return { decision: rec, effectivePayload };
}

export function defaultPolicy(): Record<string, unknown> {
  return {
    policyVersion: POLICY_VERSION,
    default: { disposition: 'allow', reason: 'default-allow' },
    rules: [
      {
        id: 'ask-explicit-approval',
        hook: 'steps/userMessage',
        when: { field: 'extension.dispatch.requiresApproval', op: 'eq', value: true },
        then: { disposition: 'ask', reason: 'requires-distinct-approver' },
      },
      {
        id: 'ask-trigger-approval',
        hook: 'steps/agentTrigger',
        when: { field: 'extension.dispatch.requiresApproval', op: 'eq', value: true },
        then: { disposition: 'ask', reason: 'requires-distinct-approver' },
      },
    ],
  };
}

// ── In-Process K2 A2A Service ───────────────────────────────────────────────

export type DispatchStatusCallback = (dispatchId: string, status: string) => void;
export type CommitIngressCallback = (
  values: Record<string, unknown>,
  extension: Record<string, unknown>,
) => void;
export type A2ATransport = (
  url: string,
  headers: Record<string, string>,
  rpc: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
export type McpExecutor = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

export class A2AService {
  readonly instanceUuid: string;
  readonly listenPort: number;
  private readonly env: Record<string, string | undefined>;
  private enabled = true;
  private directoryPath = 'config/integrations.json';
  private directoryAgentCount = 0;
  private directoryAgents = new Map<string, Record<string, unknown>>();
  private policy: Record<string, unknown> | null = null;
  private policyDigestStr: string | null = null;
  private policyError: string | null = null;
  private masterKey: Buffer;
  private replayCache: ReplayCache = createReplayCache();
  private sessionChains = new Map<string, AuditEntry[]>();
  private asks = new Map<string, Record<string, unknown>>();
  private askOrder: string[] = [];
  private tasks = new Map<string, Record<string, unknown>>();
  private taskOrder: string[] = [];
  private sequenceCounter = 0;
  private dispatchesTotal = 0;
  private dispatchesDelivered = 0;
  private dispatchesParked = 0;
  private dispatchesFailed = 0;
  private ingressTotal = 0;
  private ingressCommitted = 0;
  private mcpCallsTotal = 0;

  constructor(
    instanceUuid: string,
    listenPort = 3004,
    env: Record<string, string | undefined> = process.env,
  ) {
    this.instanceUuid = instanceUuid;
    this.listenPort = listenPort;
    this.env = env;
    const en = (env['RE_A2A_ENABLED'] ?? 'true').toLowerCase();
    if (en === 'false' || en === '0' || en === 'off' || en === 'no') {
      this.enabled = false;
    }
    this.masterKey = this.loadMasterKey(env);
    this.loadPolicyFromEnv(env);
    this.loadDirectory(undefined, env);
  }

  private loadMasterKey(env: Record<string, string | undefined>): Buffer {
    const keyFile = env['RE_A2A_SIGNING_KEY_FILE'];
    if (keyFile) {
      try {
        if (existsSync(keyFile)) {
          const raw = readFileSync(keyFile);
          const trimmed = raw.toString('utf8').trim();
          if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
            return Buffer.from(trimmed, 'hex');
          }
          if (raw.length > 0) return sha256Raw(raw);
        }
      } catch {
        // fall through to CSPRNG
      }
    }
    return randomBytes(32);
  }

  private loadPolicyFromEnv(env: Record<string, string | undefined>): void {
    const polPath = env['RE_A2A_POLICY_PATH'];
    if (!polPath) {
      this.setPolicy(defaultPolicy());
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(polPath, 'utf8')) as unknown;
      const errs = validatePolicy(parsed, false);
      if (errs.length > 0 || !isPlainObject(parsed)) {
        this.policy = null;
        this.policyError = errs[0] ?? 'invalid policy';
        this.policyDigestStr = null;
      } else {
        this.policy = parsed;
        this.policyError = null;
        this.policyDigestStr = policyDigest(parsed);
      }
    } catch (err) {
      this.policy = null;
      this.policyError = err instanceof Error ? err.message : String(err);
      this.policyDigestStr = null;
    }
  }

  loadDirectory(overridePath?: string, envOverride?: Record<string, string | undefined>): void {
    const env = envOverride ?? this.env;
    if (overridePath && overridePath.length > 0) {
      this.directoryPath = overridePath;
    } else {
      this.directoryPath =
        env['RE_A2A_DIRECTORY_PATH'] ||
        env['INTEGRATIONS_CONFIG'] ||
        'config/integrations.json';
    }
    this.directoryAgents.clear();
    this.directoryAgentCount = 0;
    try {
      if (!existsSync(this.directoryPath)) return;
      const doc = JSON.parse(readFileSync(this.directoryPath, 'utf8')) as Record<string, unknown>;
      const a2aSection = doc['a2a'];
      if (isPlainObject(a2aSection) && isPlainObject(a2aSection['agents'])) {
        for (const [k, v] of Object.entries(a2aSection['agents'])) {
          if (k && isPlainObject(v)) this.directoryAgents.set(k, v);
        }
      }
      const agents = doc['a2aAgents'];
      if (isPlainObject(agents)) {
        for (const [k, v] of Object.entries(agents)) {
          if (k && isPlainObject(v) && !this.directoryAgents.has(k)) {
            this.directoryAgents.set(k, v);
          }
        }
      } else if (Array.isArray(agents)) {
        for (const item of agents) {
          if (!isPlainObject(item)) continue;
          const key = String(item['agentId'] ?? item['id'] ?? item['name'] ?? '');
          if (key && !this.directoryAgents.has(key)) this.directoryAgents.set(key, item);
        }
      }
      if (Array.isArray(doc['integrations'])) {
        for (const item of doc['integrations']) {
          if (!isPlainObject(item)) continue;
          const typ = typeof item['type'] === 'string' ? item['type'] : '';
          const proto = typeof item['protocol'] === 'string' ? item['protocol'] : '';
          const a2aBlock = isPlainObject(item['a2a']) ? item['a2a'] : null;
          const key = String(
            item['a2aAgentId'] ?? item['agentId'] ?? item['id'] ?? item['name'] ?? '',
          );
          if (key && (typ === 'a2a' || proto === 'a2a' || a2aBlock !== null)) {
            if (!this.directoryAgents.has(key)) {
              this.directoryAgents.set(key, a2aBlock ?? item);
            }
          }
        }
      }
      this.directoryAgentCount = this.directoryAgents.size;
    } catch {
      this.directoryAgentCount = 0;
    }
  }

  resolveAgent(agentId: string): Record<string, unknown> | null {
    if (!agentId) return null;
    const found = this.directoryAgents.get(agentId);
    return found ? ({ ...found } as Record<string, unknown>) : null;
  }

  setPolicy(policy: Record<string, unknown>): void {
    const errs = validatePolicy(policy, false);
    if (errs.length > 0) {
      this.policy = null;
      this.policyError = errs[0];
      this.policyDigestStr = null;
    } else {
      this.policy = policy;
      this.policyError = null;
      this.policyDigestStr = policyDigest(policy);
    }
  }

  agentCard(baseUrl?: string): Record<string, unknown> {
    const url = baseUrl && baseUrl.length > 0 ? baseUrl : `https://127.0.0.1:${this.listenPort}`;
    return {
      name: 'RealityEngine Perception Engine (TypeScript)',
      description: 'Governed RealityEngine A2A v1.0.1 / OWASP ACS 0.1.5 perception endpoint',
      url,
      version: A2A_VERSION,
      protocolVersion: '1.0',
      instanceUuid: this.instanceUuid,
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extensions: [
          {
            uri: RE_EXTENSION_URI,
            description: 'RealityEngine re-a2a-v0.1 frame, governance, and audit extension',
            required: true,
          },
        ],
      },
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [
        {
          id: 'perception-dispatch',
          name: 'Perception Dispatch & Ingress',
          description: 'Governed A2A dispatch and completion ingress',
        },
      ],
    };
  }

  statusJson(): Record<string, unknown> {
    return {
      participation: this.enabled ? 'active' : 'not-active',
      enabled: this.enabled,
      reA2aVersion: RE_A2A_VERSION,
      a2aVersion: A2A_VERSION,
      acsVersion: ACS_VERSION,
      policyDigest: this.policyDigestStr,
      directory: {
        path: this.directoryPath,
        agentCount: this.directoryAgentCount,
        agents: Array.from(this.directoryAgents.keys()),
      },
      openSessions: this.sessionChains.size,
      telemetry: {
        dispatchesTotal: this.dispatchesTotal,
        dispatchesDelivered: this.dispatchesDelivered,
        dispatchesParked: this.dispatchesParked,
        dispatchesFailed: this.dispatchesFailed,
        ingressTotal: this.ingressTotal,
        ingressCommitted: this.ingressCommitted,
        mcpCallsTotal: this.mcpCallsTotal,
      },
      agbom: {
        reA2aVersion: RE_A2A_VERSION,
        a2aVersion: A2A_VERSION,
        acsVersion: ACS_VERSION,
        mcpWrapped: true,
        tlsProfile: 'TLSv1.3',
      },
      instanceUuid: this.instanceUuid,
    };
  }

  listAsks(statusFilter?: string): { asks: Array<Record<string, unknown>> } {
    const items: Array<Record<string, unknown>> = [];
    for (const id of this.askOrder) {
      const ask = this.asks.get(id);
      if (!ask) continue;
      if (statusFilter && ask['status'] !== statusFilter) continue;
      items.push(ask);
    }
    return { asks: items };
  }

  private appendSessionAudit(
    sessionId: string,
    hook: string,
    requestPayload: unknown,
    decision: Record<string, unknown>,
    clock: Record<string, unknown>,
  ): AuditEntry {
    const chain = this.sessionChains.get(sessionId) ?? [];
    const seq = chain.length;
    const prevHash = seq === 0 ? GENESIS_PREV_HASH : chain[seq - 1].chainHash;
    const reqHash = sha256Jcs(requestPayload);
    const record = {
      seq,
      prevHash,
      requestHash: reqHash,
      hook,
      disposition: String(decision['disposition'] ?? 'deny'),
      reason: String(decision['reason'] ?? ''),
      policyDigest: String(decision['policyDigest'] ?? GENESIS_PREV_HASH),
      klineRef: null,
      clock,
      entry: { requestId: decision['requestId'] ?? null },
    };
    const chainHash = sha256Jcs(record);
    const sessionKey = deriveSessionKey(this.masterKey, sessionId);
    const full: AuditEntry = {
      ...record,
      chainHash,
      signature: hmacSha256Jcs(sessionKey, record),
    };
    chain.push(full);
    this.sessionChains.set(sessionId, chain);
    return full;
  }

  private containsForbiddenTokenKey(node: unknown): boolean {
    if (Array.isArray(node)) return node.some((item) => this.containsForbiddenTokenKey(item));
    if (!isPlainObject(node)) return false;
    for (const [k, v] of Object.entries(node)) {
      const kl = k.toLowerCase();
      if (kl === 'token' || kl === 'bearertoken' || kl === 'accesstoken' || kl === 'authorization') {
        return true;
      }
      if (this.containsForbiddenTokenKey(v)) return true;
    }
    return false;
  }

  private jsonRpcError(
    id: unknown,
    code: number,
    message: string,
    data?: Record<string, unknown>,
  ): Record<string, unknown> {
    const err: Record<string, unknown> = { code, message };
    if (data !== undefined) err['data'] = data;
    return { jsonrpc: '2.0', id: id ?? null, error: err };
  }

  private jsonRpcOk(id: unknown, result: Record<string, unknown>): Record<string, unknown> {
    return { jsonrpc: '2.0', id: id ?? null, result };
  }

  resolveAsk(
    askId: string,
    body: unknown,
    onDispatchStatus?: DispatchStatusCallback,
  ): [number, Record<string, unknown>] {
    if (!isPlainObject(body)) {
      return [400, { error: 'ask resolution body must be a JSON object' }];
    }
    const decision = typeof body['decision'] === 'string' ? body['decision'] : '';
    const approver = typeof body['approver'] === 'string' ? body['approver'] : '';
    const resReason = typeof body['reason'] === 'string' ? body['reason'] : '';
    if ((decision !== 'approve' && decision !== 'deny') || !approver) {
      return [400, { error: "decision ('approve'|'deny') and non-empty approver are required" }];
    }
    const ask = this.asks.get(askId);
    if (!ask) return [404, { error: 'Ask not found' }];
    if (ask['status'] !== 'pending') return [409, { error: 'Ask already resolved' }];
    if (approver === ask['preparer']) {
      return [403, { error: 'approver must differ from preparer' }];
    }

    const updated: Record<string, unknown> = {
      ...ask,
      status: decision === 'approve' ? 'approved' : 'denied',
      approver,
      resolvedAt: Date.now(),
    };
    if (resReason) updated['resolutionReason'] = resReason;
    this.asks.set(askId, updated);

    const sessionId = String(ask['sessionId'] ?? '');
    const dispatchId = String(ask['dispatchId'] ?? '');
    this.ingressTotal += 1;
    const seq = ++this.sequenceCounter;
    const clock = { instance: this.instanceUuid, lamport: seq, step: seq };
    this.appendSessionAudit(
      sessionId,
      'steps/askResolution',
      body,
      {
        hook: 'steps/askResolution',
        disposition: decision === 'approve' ? 'allow' : 'deny',
        reason: resReason || decision,
        policyDigest: this.policyDigestStr ?? GENESIS_PREV_HASH,
        requestId: askId,
        sessionId,
        clock,
      },
      clock,
    );
    if (onDispatchStatus && dispatchId) {
      onDispatchStatus(dispatchId, decision === 'approve' ? 'unparked' : 'failed');
    }
    return [200, { success: true, ask: updated }];
  }

  private validateFrameProfile(ext: Record<string, unknown>): string | null {
    const profileVal = ext['profile'];
    const hasFrameProfile =
      profileVal === 'frame' ||
      (Array.isArray(profileVal) && profileVal.some((p) => p === 'frame'));
    if (!hasFrameProfile && !('frame' in ext)) return null;
    const frame = ext['frame'];
    if (!isPlainObject(frame)) {
      return 'frame extension profile requires extension.frame object';
    }
    const assetId = typeof frame['assetId'] === 'string' ? frame['assetId'] : '';
    const cont = isPlainObject(frame['continuation']) ? frame['continuation'] : {};
    const contId = typeof cont['continuationId'] === 'string' ? cont['continuationId'] : '';
    if (!assetId || !contId) {
      return 'frame extension profile requires frame.assetId and frame.continuation.continuationId';
    }
    return null;
  }

  private extractCommitValues(msg: Record<string, unknown>): Record<string, unknown> | null {
    const parts = msg['parts'];
    if (!Array.isArray(parts)) return null;
    for (const part of parts) {
      if (!isPlainObject(part)) continue;
      const data = part['data'];
      if (!isPlainObject(data)) continue;
      if (isPlainObject(data['values'])) {
        return data['values'];
      }
    }
    return null;
  }

  private envValue(name: string): string {
    return (this.env[name] ?? process.env[name] ?? '').trim();
  }

  private tlsProfileActive(): boolean {
    return (
      this.envValue('RE_TLS').toLowerCase() === 'on' ||
      this.envValue('RE_TLS_CA').length > 0 ||
      this.envValue('RE_TLS_CERT').length > 0
    );
  }

  private async defaultHttpTransport(
    targetUrl: string,
    headers: Record<string, string>,
    rpc: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsedUrl = new URL(targetUrl);
    const payload = Buffer.from(JSON.stringify(rpc), 'utf8');
    const isHttps = parsedUrl.protocol === 'https:';
    const caPath = this.envValue('RE_TLS_CA');
    const certPath = this.envValue('RE_TLS_CERT');
    const keyPath = this.envValue('RE_TLS_KEY');

    let agent = isHttps ? laneAgentFor(parsedUrl) : undefined;
    const reqFn = isHttps ? httpsRequest : httpRequest;

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const opts: Record<string, unknown> = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          ...headers,
        },
        timeout: 15_000,
      };
      if (agent) {
        opts['agent'] = agent;
      } else if (isHttps && (caPath || certPath)) {
        opts['minVersion'] = 'TLSv1.3';
        if (caPath && existsSync(caPath)) opts['ca'] = readFileSync(caPath);
        if (certPath && existsSync(certPath)) opts['cert'] = readFileSync(certPath);
        if (keyPath && existsSync(keyPath)) opts['key'] = readFileSync(keyPath);
      } else if (isHttps) {
        opts['minVersion'] = 'TLSv1.3';
      }

      const req = reqFn(parsedUrl, opts, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          const code = res.statusCode ?? 0;
          if (!text) {
            resolve(
              code >= 400
                ? { error: { code: -32000, message: `HTTP ${code}` } }
                : {},
            );
            return;
          }
          try {
            const doc = JSON.parse(text) as Record<string, unknown>;
            if (code >= 400 && !isPlainObject(doc['error'])) {
              resolve({ error: { code: -32000, message: `HTTP ${code}`, data: doc } });
            } else {
              resolve(doc);
            }
          } catch {
            resolve(
              code >= 400
                ? { error: { code: -32000, message: `HTTP ${code}: ${text}` } }
                : { raw: text },
            );
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('A2A dispatch timeout'));
      });
      req.write(payload);
      req.end();
    });
  }

  async dispatchA2a(
    request: Record<string, unknown>,
    onDispatchStatus?: DispatchStatusCallback,
    transport?: A2ATransport,
  ): Promise<Record<string, unknown>> {
    this.dispatchesTotal += 1;
    if (!isPlainObject(request)) {
      this.dispatchesFailed += 1;
      return { status: 'failed', error: 'dispatch request must be a JSON object' };
    }
    const agentId = typeof request['agentId'] === 'string' ? request['agentId'] : '';
    const reqUrl =
      (typeof request['targetUrl'] === 'string' && request['targetUrl']) ||
      (typeof request['url'] === 'string' && request['url']) ||
      '';
    const skill =
      typeof request['skill'] === 'string' && request['skill']
        ? request['skill']
        : 'perception-dispatch';
    const sessionId =
      (typeof request['contextId'] === 'string' && request['contextId']) ||
      (typeof request['sessionId'] === 'string' && request['sessionId']) ||
      'default';
    const preparer =
      typeof request['preparer'] === 'string' && request['preparer']
        ? request['preparer']
        : this.instanceUuid;
    const requiresApproval = request['requiresApproval'] === true;
    const attempt =
      typeof request['attempt'] === 'number' && request['attempt'] > 0 ? request['attempt'] : 1;

    const agentMeta = agentId ? this.resolveAgent(agentId) : null;
    const targetUrl = reqUrl || (agentMeta && typeof agentMeta['url'] === 'string' ? agentMeta['url'] : '');

    const seq = ++this.sequenceCounter;
    const dispatchId =
      typeof request['dispatchId'] === 'string' && request['dispatchId']
        ? request['dispatchId']
        : `disp-${seq}`;
    const now = Date.now();
    const clock = { instance: this.instanceUuid, lamport: seq, step: seq };
    const extDisp: Record<string, unknown> = {
      dispatchId,
      preparer,
      requiresApproval,
      agentId,
      skill,
      instanceUuid: this.instanceUuid,
    };
    const evalPayload: Record<string, unknown> = {
      request: {
        requestId: `trig-${dispatchId}-${attempt}`,
        sessionId,
        nonce: typeof request['nonce'] === 'string' ? request['nonce'] : '',
        timestampMs: now,
      },
      caller: isPlainObject(request['caller']) ? request['caller'] : { service: 'perception-engine' },
      extension: { dispatch: extDisp },
    };

    const evalRes = evaluatePolicy(this.policy, 'steps/agentTrigger', evalPayload, {
      clock,
      nowMs: now,
    });
    const decision = evalRes.decision;
    const auditEntry = this.appendSessionAudit(
      sessionId,
      'steps/agentTrigger',
      evalPayload,
      decision,
      clock,
    );
    const disposition = String(decision['disposition'] ?? 'deny');

    if (disposition === 'ask') {
      const askId = `ask-${seq}`;
      this.asks.set(askId, {
        askId,
        dispatchId,
        sessionId,
        hook: 'steps/agentTrigger',
        reason: String(decision['reason'] ?? ''),
        requestHash: auditEntry.requestHash,
        policyDigest: decision['policyDigest'],
        preparer,
        status: 'pending',
      });
      this.askOrder.push(askId);
      while (this.askOrder.length > 256) {
        const old = this.askOrder.shift();
        if (old) this.asks.delete(old);
      }
      this.dispatchesParked += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'parked');
      return { status: 'parked', dispatchId, askId, decision, audit: auditEntry };
    }
    if (disposition === 'defer') {
      this.dispatchesParked += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'parked');
      return { status: 'parked', dispatchId, decision, audit: auditEntry };
    }
    if (disposition === 'deny') {
      this.dispatchesFailed += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'failed');
      return { status: 'failed', dispatchId, error: 'policy_denied', decision, audit: auditEntry };
    }

    if (!targetUrl) {
      this.dispatchesFailed += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'failed');
      return { status: 'failed', dispatchId, error: 'missing_target_url', audit: auditEntry };
    }

    const agentMtls = agentMeta?.['mtls'] === true;
    const tlsRequired = this.tlsProfileActive() || agentMtls;
    if (tlsRequired && !targetUrl.toLowerCase().startsWith('https://')) {
      this.dispatchesFailed += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'failed');
      return {
        status: 'failed',
        dispatchId,
        error: 'tls_profile_violation: HTTPS required when RE_TLS=on or mtls=true',
        audit: auditEntry,
      };
    }
    if (!transport && tlsRequired && this.envValue('RE_TLS').toLowerCase() === 'on') {
      const ca = this.envValue('RE_TLS_CA');
      const cert = this.envValue('RE_TLS_CERT');
      const key = this.envValue('RE_TLS_KEY');
      if (!ca || !cert || !key || !existsSync(ca) || !existsSync(cert) || !existsSync(key)) {
        this.dispatchesFailed += 1;
        if (onDispatchStatus) onDispatchStatus(dispatchId, 'failed');
        return {
          status: 'failed',
          dispatchId,
          error: 'tls_profile_violation: missing mTLS CA/cert/key under RE_TLS=on',
          audit: auditEntry,
        };
      }
    }

    const messageId = `re:${this.instanceUuid}:${dispatchId}:${attempt}`;
    const parts = Array.isArray(request['parts'])
      ? request['parts']
      : 'payload' in request && request['payload'] !== undefined
        ? [{ data: request['payload'] }]
        : [];
    const rpc: Record<string, unknown> = {
      jsonrpc: '2.0',
      id: messageId,
      method: 'message/send',
      params: {
        message: {
          messageId,
          contextId: sessionId,
          role: 'user',
          parts,
          metadata: {
            [RE_EXTENSION_URI]: {
              dispatch: {
                dispatchId,
                preparer,
                instanceUuid: this.instanceUuid,
                agentId,
                skill,
              },
              context: { scope: 'dispatch', contextId: sessionId },
            },
          },
        },
      },
    };
    const headers = { 'A2A-Version': '1.0', 'A2A-Extensions': RE_EXTENSION_URI };
    const txFn = transport ?? this.defaultHttpTransport.bind(this);

    let respJson: Record<string, unknown>;
    try {
      respJson = await txFn(targetUrl, headers, rpc);
    } catch (err) {
      this.dispatchesFailed += 1;
      if (onDispatchStatus) onDispatchStatus(dispatchId, 'failed');
      return {
        status: 'failed',
        dispatchId,
        messageId,
        targetUrl,
        error: `transport_error: ${err instanceof Error ? err.message : String(err)}`,
        audit: auditEntry,
      };
    }

    const hasRpcErr = isPlainObject(respJson['error']);
    const resObj = isPlainObject(respJson['result']) ? respJson['result'] : {};
    const taskObj = isPlainObject(resObj['task']) ? resObj['task'] : resObj;
    const statusObj = isPlainObject(taskObj['status']) ? taskObj['status'] : {};
    const stateStr = typeof statusObj['state'] === 'string' ? statusObj['state'] : '';

    let mappedStatus = 'delivered';
    if (
      hasRpcErr ||
      stateStr === 'TASK_STATE_FAILED' ||
      stateStr === 'TASK_STATE_CANCELED' ||
      stateStr === 'TASK_STATE_REJECTED'
    ) {
      mappedStatus = 'failed';
      this.dispatchesFailed += 1;
    } else if (stateStr === 'TASK_STATE_INPUT_REQUIRED' || stateStr === 'TASK_STATE_AUTH_REQUIRED') {
      mappedStatus = 'parked';
      this.dispatchesParked += 1;
    } else {
      this.dispatchesDelivered += 1;
    }

    const s2 = ++this.sequenceCounter;
    const clock2 = { instance: this.instanceUuid, lamport: s2, step: s2 };
    const deliveryAudit = this.appendSessionAudit(
      sessionId,
      'steps/dispatchDelivery',
      rpc,
      {
        hook: 'steps/dispatchDelivery',
        disposition: mappedStatus === 'failed' ? 'deny' : 'allow',
        reason: mappedStatus,
        policyDigest: this.policyDigestStr ?? GENESIS_PREV_HASH,
        requestId: messageId,
        sessionId,
        clock: clock2,
      },
      clock2,
    );
    if (onDispatchStatus) onDispatchStatus(dispatchId, mappedStatus);
    return {
      status: mappedStatus,
      dispatchId,
      messageId,
      targetUrl,
      response: respJson,
      audit: deliveryAudit,
    };
  }

  wrapMcpCall(
    sessionId: string,
    mcpMethod: string,
    params: Record<string, unknown> = {},
    executor?: McpExecutor,
  ): Record<string, unknown> {
    const hook = mcpMethod.startsWith('protocols/MCP/') ? mcpMethod : `protocols/MCP/${mcpMethod}`;
    const effSession = sessionId || 'default';
    this.mcpCallsTotal += 1;
    const seq = ++this.sequenceCounter;
    const now = Date.now();
    const clock = { instance: this.instanceUuid, lamport: seq, step: seq };
    const evalPayload = {
      request: { requestId: `mcp-${seq}`, sessionId: effSession, timestampMs: now },
      extension: { mcp: { method: mcpMethod, params } },
    };
    const evalRes = evaluatePolicy(this.policy, hook, evalPayload, { clock, nowMs: now });
    const decision = evalRes.decision;
    const auditEntry = this.appendSessionAudit(effSession, hook, evalPayload, decision, clock);
    if (decision['disposition'] !== 'allow') {
      return { allowed: false, hook, decision, audit: auditEntry };
    }
    const execRes = executor ? executor(mcpMethod, params) : { method: mcpMethod, ok: true };
    return { allowed: true, hook, decision, audit: auditEntry, result: execRes };
  }

  handleRpc(
    headersLower: Record<string, string | undefined>,
    body: unknown,
    onDispatchStatus?: DispatchStatusCallback,
    onCommitIngress?: CommitIngressCallback,
  ): [number, Record<string, unknown>] {
    if (!isPlainObject(body)) {
      return [400, this.jsonRpcError(null, -32600, 'Invalid JSON-RPC request object')];
    }
    const rpcId = 'id' in body ? body['id'] : null;
    const rawMethod = typeof body['method'] === 'string' ? body['method'] : '';
    if (body['jsonrpc'] !== '2.0' || !rawMethod) {
      return [400, this.jsonRpcError(rpcId, -32600, "Invalid Request: expected jsonrpc '2.0' and method")];
    }
    const method =
      rawMethod === 'SendMessage'
        ? 'message/send'
        : rawMethod === 'GetTask'
          ? 'tasks/get'
          : rawMethod === 'CancelTask'
            ? 'tasks/cancel'
            : rawMethod;

    const ver = headersLower['a2a-version'];
    if (ver !== undefined && ver !== '1.0' && ver !== A2A_VERSION) {
      return [400, this.jsonRpcError(rpcId, -32602, 'Unsupported A2A-Version header')];
    }
    const exts = headersLower['a2a-extensions'];
    if (!exts) {
      return [400, this.jsonRpcError(rpcId, -32602, 'Missing A2A-Extensions header')];
    }
    if (!exts.includes(RE_EXTENSION_URI)) {
      return [
        400,
        this.jsonRpcError(rpcId, -32602, 'Missing required re-a2a-v0.1 URI in A2A-Extensions'),
      ];
    }

    const params = isPlainObject(body['params']) ? body['params'] : {};

    if (method === 'tasks/get') {
      const taskId = typeof params['id'] === 'string' ? params['id'] : '';
      const task = this.tasks.get(taskId);
      if (!task) return [404, this.jsonRpcError(rpcId, -32004, 'Task not found')];
      return [200, this.jsonRpcOk(rpcId, { task })];
    }

    if (method === 'tasks/cancel') {
      const taskId = typeof params['id'] === 'string' ? params['id'] : '';
      const task = this.tasks.get(taskId);
      if (!task) return [404, this.jsonRpcError(rpcId, -32004, 'Task not found')];
      const canceled = { ...task, status: { state: 'TASK_STATE_CANCELED' } };
      this.tasks.set(taskId, canceled);
      return [200, this.jsonRpcOk(rpcId, { task: canceled })];
    }

    if (method !== 'message/send') {
      return [404, this.jsonRpcError(rpcId, -32601, `Method not found: ${method}`)];
    }
    if (!this.enabled) {
      return [503, this.jsonRpcError(rpcId, -32002, 'A2A participation is not-active')];
    }

    const msg = params['message'];
    if (!isPlainObject(msg)) {
      return [400, this.jsonRpcError(rpcId, -32602, 'params.message object is required')];
    }
    const metadata = isPlainObject(msg['metadata']) ? msg['metadata'] : {};
    const ext = metadata[RE_EXTENSION_URI];
    if (!isPlainObject(ext)) {
      return [
        400,
        this.jsonRpcError(rpcId, -32602, 'message.metadata must include re-a2a-v0.1 extension object'),
      ];
    }
    if (this.containsForbiddenTokenKey(ext)) {
      return [400, this.jsonRpcError(rpcId, -32602, 'token_in_extension_forbidden')];
    }
    const frameErr = this.validateFrameProfile(ext);
    if (frameErr) {
      return [400, this.jsonRpcError(rpcId, -32602, frameErr)];
    }

    const extCtx = isPlainObject(ext['context']) ? ext['context'] : {};
    const extDisp = isPlainObject(ext['dispatch']) ? ext['dispatch'] : {};
    const sessionId =
      (typeof msg['contextId'] === 'string' && msg['contextId']) ||
      (typeof extCtx['contextId'] === 'string' && extCtx['contextId']) ||
      'default';
    const dispatchId = typeof extDisp['dispatchId'] === 'string' ? extDisp['dispatchId'] : '';
    const msgId = typeof msg['messageId'] === 'string' ? msg['messageId'] : '';
    const preparer =
      (typeof extDisp['preparer'] === 'string' && extDisp['preparer']) ||
      (typeof extDisp['instanceUuid'] === 'string' && extDisp['instanceUuid']) ||
      this.instanceUuid;
    const hook =
      typeof ext['hook'] === 'string' && ext['hook'] ? ext['hook'] : 'steps/userMessage';

    this.ingressTotal += 1;
    const seq = ++this.sequenceCounter;
    const effDispatchId = dispatchId || `dispatch-${seq}`;
    const reqId = msgId || `req-${seq}`;
    const now = Date.now();
    const clock = { instance: this.instanceUuid, lamport: seq, step: seq };
    const evalPayload: Record<string, unknown> = {
      request: {
        requestId: reqId,
        sessionId,
        nonce: typeof msg['nonce'] === 'string' ? msg['nonce'] : '',
        timestampMs: typeof msg['timestampMs'] === 'number' ? msg['timestampMs'] : now,
      },
      caller: isPlainObject(params['caller']) ? params['caller'] : { service: 'a2a-caller' },
      extension: ext,
      message: msg,
    };

    const evalRes = evaluatePolicy(this.policy, hook, evalPayload, {
      clock,
      replayCache: this.replayCache,
      nowMs: now,
    });
    const decision = evalRes.decision;
    const auditEntry = this.appendSessionAudit(sessionId, hook, evalPayload, decision, clock);
    const disposition = String(decision['disposition'] ?? 'deny');

    const commitVals =
      disposition !== 'deny' && disposition !== 'ask' ? this.extractCommitValues(msg) : null;
    if (commitVals) {
      const cSeq = ++this.sequenceCounter;
      const cClock = { instance: this.instanceUuid, lamport: cSeq, step: cSeq };
      const cPayload = {
        request: { requestId: `${reqId}-commit`, sessionId, timestampMs: now },
        extension: ext,
        values: commitVals,
      };
      const cRes = evaluatePolicy(this.policy, 'steps/memoryStore', cPayload, {
        clock: cClock,
        nowMs: now,
      });
      const cDec = cRes.decision;
      const cAudit = this.appendSessionAudit(sessionId, 'steps/memoryStore', cPayload, cDec, cClock);
      if (cDec['disposition'] === 'allow') {
        this.ingressCommitted += 1;
        if (onCommitIngress) onCommitIngress(commitVals, ext);
      } else {
        return [
          403,
          this.jsonRpcError(rpcId, -32001, 'Commit denied by steps/memoryStore', {
            decision: cDec,
            audit: cAudit,
          }),
        ];
      }
    }

    let askId = '';
    if (disposition === 'ask') {
      askId = `ask-${seq}`;
      this.asks.set(askId, {
        askId,
        dispatchId: effDispatchId,
        sessionId,
        hook,
        reason: String(decision['reason'] ?? ''),
        requestHash: auditEntry.requestHash,
        policyDigest: decision['policyDigest'],
        preparer,
        status: 'pending',
      });
      this.askOrder.push(askId);
      while (this.askOrder.length > 256) {
        const old = this.askOrder.shift();
        if (old) this.asks.delete(old);
      }
    }

    const taskId = `task-${seq}`;
    const taskState =
      disposition === 'ask'
        ? 'TASK_STATE_INPUT_REQUIRED'
        : disposition === 'deny'
          ? 'TASK_STATE_FAILED'
          : 'TASK_STATE_COMPLETED';
    const taskObj: Record<string, unknown> = {
      id: taskId,
      contextId: sessionId,
      status: { state: taskState },
      artifacts: [
        {
          artifactId: `art-${seq}`,
          parts: [{ data: { accepted: disposition === 'allow', disposition } }],
          metadata: { [RE_EXTENSION_URI]: ext },
        },
      ],
    };
    this.tasks.set(taskId, taskObj);
    this.taskOrder.push(taskId);
    while (this.taskOrder.length > 256) {
      const old = this.taskOrder.shift();
      if (old) this.tasks.delete(old);
    }

    if (disposition === 'deny') {
      return [
        403,
        this.jsonRpcError(rpcId, -32001, 'Policy denied request', {
          decision,
          audit: auditEntry,
        }),
      ];
    }
    if (disposition === 'ask') {
      if (onDispatchStatus && dispatchId) onDispatchStatus(dispatchId, 'parked');
      return [200, this.jsonRpcOk(rpcId, { task: taskObj, askId, decision, audit: auditEntry })];
    }
    return [200, this.jsonRpcOk(rpcId, { task: taskObj, decision, audit: auditEntry })];
  }
}
