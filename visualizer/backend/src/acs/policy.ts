import { readFileSync } from 'node:fs';
import { jcs, sha256Jcs } from './crypto.js';
import type { AcsDecisionProposal } from './dispositions.js';
import type { HookEvalContext, HookEvaluator } from './endpoint.js';

/**
 * The Guardian's per-call policy (RealityEngine_CI#1175): a K7 decision table
 * (`re-a2a-policy-v0.1`, A2A_FRAMEWORK_SPEC § 7.1) over the hooks the Guardian
 * decides. RealityEngine_CI generates the MCP one from mcp/manifest.json
 * (config/acs-mcp-policy.json); RE_ACS_POLICY_PATH names it.
 *
 * Semantics are § 7.1's exactly: the first rule whose hook matches and whose
 * `when` holds decides, else `default`; leaves compare JCS-canonical values; a
 * missing path makes every op false except `absent`. The fields a rule reads:
 *   request.*   the hook's payload (for an MCP call, its params: name, arguments)
 *   metadata.*  the request's metadata (session_id, agent_id)
 *   caller.*    { agentId, sessionId } as the Guardian authenticated them
 */
export const POLICY_VERSION = 're-a2a-policy-v0.1';

const FORBIDDEN_POLICY_FIELDS = new Set(['triggerConfig', 'severity', 'paging', 'runbook', 'sla', 'slaSeconds']);
const VALID_OPS = new Set(['eq', 'ne', 'in', 'notIn', 'prefix', 'exists', 'absent']);
// The dispositions the Guardian's policy may name. modify and defer need the
// payload rewriting and continuation K7 holds in the PE; this table does not.
const GUARDIAN_DISPOSITIONS = new Set(['allow', 'deny', 'ask']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const root = (dotted: string): string => dotted.split('.')[0] ?? dotted;

export interface GuardianPolicy {
  document: Obj;
  digest: string;
}

function validatePredicate(node: unknown, path: string, errors: string[]): void {
  if (!isObj(node) || Object.keys(node).length === 0) {
    errors.push(`${path}: predicate must be a non-empty object`);
    return;
  }
  for (const k of ['all', 'any'] as const) {
    if (k in node) {
      const list = node[k];
      if (!Array.isArray(list)) errors.push(`${path}.${k}: must be a list`);
      else list.forEach((ch, i) => validatePredicate(ch, `${path}.${k}[${i}]`, errors));
      return;
    }
  }
  if ('not' in node) {
    validatePredicate(node['not'], `${path}.not`, errors);
    return;
  }
  const field = typeof node['field'] === 'string' ? node['field'] : '';
  if (!field) errors.push(`${path}.field: missing string field`);
  else if (FORBIDDEN_POLICY_FIELDS.has(root(field))) errors.push(`${path}: forbidden policy field '${field}'`);
  if (!VALID_OPS.has(String(node['op'] ?? ''))) errors.push(`${path}.op: invalid operator '${String(node['op'])}'`);
}

/** Every reason the document is refused; empty when it loads. */
export function validateGuardianPolicy(doc: unknown, knownHooks: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  if (!isObj(doc)) return ['policy document must be a JSON object'];
  if (doc['policyVersion'] !== POLICY_VERSION) errors.push(`policyVersion must equal '${POLICY_VERSION}'`);
  const def = doc['default'];
  if (!isObj(def)) errors.push("missing mandatory 'default' block");
  else if (def['disposition'] !== 'allow' && def['disposition'] !== 'deny') {
    errors.push("default.disposition must be 'allow' or 'deny'");
  }
  const rules = doc['rules'];
  if (!Array.isArray(rules)) return [...errors, "'rules' must be a list"];
  rules.forEach((rule, i) => {
    const p = `rules[${i}]`;
    if (!isObj(rule)) {
      errors.push(`${p}: rule must be an object`);
      return;
    }
    const hook = typeof rule['hook'] === 'string' ? rule['hook'] : '';
    if (!knownHooks.has(hook)) errors.push(`${p}.hook: unknown hook '${hook}'`);
    validatePredicate(rule['when'], `${p}.when`, errors);
    const then = rule['then'];
    if (!isObj(then)) errors.push(`${p}.then: must be an object`);
    else if (!GUARDIAN_DISPOSITIONS.has(String(then['disposition'] ?? ''))) {
      errors.push(`${p}.then.disposition: '${String(then['disposition'])}' is not one the Guardian's policy may name`);
    }
  });
  return errors;
}

function lookup(payload: unknown, dotted: string): [boolean, unknown] {
  let cur: unknown = payload;
  for (const part of dotted.split('.')) {
    if (!isObj(cur) || !(part in cur)) return [false, undefined];
    cur = cur[part];
  }
  return [true, cur];
}

function holds(pred: unknown, ctx: unknown): boolean {
  if (!isObj(pred)) throw new Error('predicate must be an object');
  if ('all' in pred) return (pred['all'] as unknown[]).every((ch) => holds(ch, ctx));
  if ('any' in pred) return (pred['any'] as unknown[]).some((ch) => holds(ch, ctx));
  if ('not' in pred) return !holds(pred['not'], ctx);
  const op = String(pred['op']);
  const [found, val] = lookup(ctx, String(pred['field']));
  if (op === 'exists') return found;
  if (op === 'absent') return !found;
  if (!found) return false;
  const target = pred['value'] ?? null;
  switch (op) {
    case 'eq': return jcs(val) === jcs(target);
    case 'ne': return jcs(val) !== jcs(target);
    case 'in': return Array.isArray(target) && target.some((t) => jcs(t) === jcs(val));
    case 'notIn': return Array.isArray(target) && target.every((t) => jcs(t) !== jcs(val));
    case 'prefix': return typeof val === 'string' && typeof target === 'string' && val.startsWith(target);
    default: throw new Error(`unsupported operator '${op}'`);
  }
}

/** The context a rule's fields address, from the Guardian's hook context. */
export function policyContext(ctx: HookEvalContext): Obj {
  return {
    request: isObj(ctx.params['payload']) ? ctx.params['payload'] : {},
    metadata: isObj(ctx.params['metadata']) ? ctx.params['metadata'] : {},
    caller: { agentId: ctx.agentId, sessionId: ctx.sessionId },
  };
}

/** Decide one hook by the table: first matching rule, else default; fail closed on any error. */
export function decideByPolicy(policy: GuardianPolicy, ctx: HookEvalContext): AcsDecisionProposal {
  const doc = policy.document;
  const input = policyContext(ctx);
  let then: Obj | null = null;
  let ruleId = '';
  try {
    for (const rule of doc['rules'] as Obj[]) {
      if (rule['hook'] !== ctx.hook) continue;
      if (holds(rule['when'], input)) {
        then = rule['then'] as Obj;
        ruleId = typeof rule['id'] === 'string' ? rule['id'] : '';
        break;
      }
    }
  } catch {
    return { disposition: 'deny', reason: 'policy evaluation failed (fail-closed)', reason_code: 'evaluation_error_fail_closed' };
  }
  const src = then ?? (doc['default'] as Obj);
  const disposition = String(src['disposition'] ?? 'deny');
  const reason = String(src['reason'] ?? (ruleId || 'default'));
  if (disposition === 'allow') return { disposition: 'allow', reason, reason_code: ruleId ? `rule:${ruleId}` : 'policy_default' };
  if (disposition === 'ask') return { disposition: 'ask', reason, reason_code: 'requires_approval', preparer: ctx.agentId };
  return { disposition: 'deny', reason, reason_code: ruleId ? `rule:${ruleId}` : 'policy_default_deny' };
}

export function loadGuardianPolicy(path: string, knownHooks: ReadonlySet<string>): GuardianPolicy {
  const doc: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const errors = validateGuardianPolicy(doc, knownHooks);
  if (errors.length > 0) throw new Error(`ACS policy ${path} refused: ${errors.join('; ')}`);
  return { document: doc as Obj, digest: sha256Jcs(doc) };
}

export function policyEvaluator(policy: GuardianPolicy): HookEvaluator {
  return (ctx) => decideByPolicy(policy, ctx);
}

/**
 * The deployment's policy: RE_ACS_POLICY_PATH. null when it names none; an
 * error when it names one that does not load, so the Guardian refuses to
 * start rather than decide without it.
 */
export function guardianPolicyFromEnv(
  knownHooks: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): { policy: GuardianPolicy } | { error: string } | null {
  const path = (env['RE_ACS_POLICY_PATH'] ?? '').trim();
  if (!path) return null;
  try {
    return { policy: loadGuardianPolicy(path, knownHooks) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
