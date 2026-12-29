// AAuth runtime verification policy (RealityEngine_CI docs/AAUTH_PROFILE.md
// § 5.5; owner, 2026-12-29). Manager holds the policy the operator chose in
// Settings › AAuth verification and pushes each change to every suite verifier:
//
//   GET /api/aauth/verification-policy   the policy and each verifier's state
//   PUT /api/aauth/verification-policy   {signatureWindowSeconds, requireNonce, requireAlg}
//
// A verifier is `applied` only when it answered the push (or a later read)
// with exactly the policy in force; otherwise it is `stale`, never applied.
// Every GET re-reads each verifier, so one that restarted onto its boot value
// shows stale until the next push. Calls go over the default axios instance,
// which carries the lane's mTLS agent (laneTls.installAxios in server.ts).

import axios from 'axios';
import { existsSync, readFileSync } from 'fs';
import type { Express, Request, Response } from 'express';

export interface VerificationPolicy {
  signatureWindowSeconds: number;
  requireNonce: boolean;
  requireAlg: boolean;
}

export const DEFAULT_POLICY: VerificationPolicy = { signatureWindowSeconds: 60, requireNonce: false, requireAlg: false };
export const WINDOW_BOUNDS = { min: 1, max: 3600 } as const;

export interface Verifier {
  name: string;
  /** The verifier's base URL; the policy is at `<url>/aauth/verification-policy`. */
  url: string;
  /** Its service token for the policy role (lifecycle: `aauth-policy`). */
  token?: string;
}

export interface VerifierState {
  name: string;
  url: string;
  state: 'applied' | 'stale';
  /** What the verifier reported, when it reported a policy. */
  reported?: VerificationPolicy;
  error?: string;
  checkedAt: string;
}

export interface PolicyHttp {
  get(url: string, headers: Record<string, string>): Promise<{ status: number; data: unknown }>;
  put(url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; data: unknown }>;
}

const keep = { validateStatus: () => true, timeout: 5_000 };
export const axiosPolicyHttp: PolicyHttp = {
  get: async (url, headers) => { const r = await axios.get(url, { ...keep, headers }); return { status: r.status, data: r.data }; },
  put: async (url, body, headers) => { const r = await axios.put(url, body, { ...keep, headers }); return { status: r.status, data: r.data }; },
};

/** The § 5.5 bounds: null when valid, else the reason (answered 400). The whole policy is required. */
export function validPolicy(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'a JSON object is required';
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => !(k in DEFAULT_POLICY));
  if (extra.length) return `unknown field(s): ${extra.join(', ')}`;
  const w = b.signatureWindowSeconds;
  if (!Number.isInteger(w) || (w as number) < WINDOW_BOUNDS.min || (w as number) > WINDOW_BOUNDS.max) {
    return `signatureWindowSeconds must be an integer in [${WINDOW_BOUNDS.min}, ${WINDOW_BOUNDS.max}]`;
  }
  for (const k of ['requireNonce', 'requireAlg'] as const) {
    if (typeof b[k] !== 'boolean') return `${k} must be a boolean`;
  }
  return null;
}

const asPolicy = (b: unknown): VerificationPolicy | null => (validPolicy(b) === null ? (b as VerificationPolicy) : null);
const samePolicy = (a: VerificationPolicy, b: VerificationPolicy) =>
  a.signatureWindowSeconds === b.signatureWindowSeconds && a.requireNonce === b.requireNonce && a.requireAlg === b.requireAlg;

const flag = (v: string | undefined, fallback: boolean): boolean =>
  v === undefined || v.trim() === '' ? fallback : ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase());

/** The boot value (§ 5.5): RE_AAUTH_SIGNATURE_WINDOW_SECONDS, RE_AAUTH_REQUIRE_NONCE, RE_AAUTH_REQUIRE_ALG. */
export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): VerificationPolicy | { error: string } {
  const raw = env['RE_AAUTH_SIGNATURE_WINDOW_SECONDS']?.trim();
  const p = {
    signatureWindowSeconds: raw ? Number(raw) : DEFAULT_POLICY.signatureWindowSeconds,
    requireNonce: flag(env['RE_AAUTH_REQUIRE_NONCE'], DEFAULT_POLICY.requireNonce),
    requireAlg: flag(env['RE_AAUTH_REQUIRE_ALG'], DEFAULT_POLICY.requireAlg),
  };
  const invalid = validPolicy(p);
  return invalid ? { error: `RE_AAUTH_*: ${invalid}` } : p;
}

const tokenFrom = (file: string | undefined, inline: string | undefined): string | undefined => {
  const f = file?.trim();
  if (f) return existsSync(f) ? readFileSync(f, 'utf8').trim() || undefined : undefined;
  return inline?.trim() || undefined;
};

/**
 * The suite verifiers this Manager pushes to:
 * - the lifecycle, from LIFECYCLE_URL with LIFECYCLE_AAUTH_POLICY_TOKEN_FILE
 *   (or LIFECYCLE_AAUTH_POLICY_TOKEN);
 * - any others from AAUTH_VERIFIERS_FILE, a JSON list of
 *   {name, url, tokenFile?}, as each verifier gains the route.
 */
export function verifiersFromEnv(env: NodeJS.ProcessEnv = process.env): Verifier[] {
  const out: Verifier[] = [];
  const lifecycle = env['LIFECYCLE_URL']?.trim();
  if (lifecycle) {
    out.push({ name: 'lifecycle', url: lifecycle,
               token: tokenFrom(env['LIFECYCLE_AAUTH_POLICY_TOKEN_FILE'], env['LIFECYCLE_AAUTH_POLICY_TOKEN']) });
  }
  const file = env['AAUTH_VERIFIERS_FILE']?.trim();
  if (file && existsSync(file)) {
    const list = JSON.parse(readFileSync(file, 'utf8')) as Array<{ name?: string; url?: string; tokenFile?: string }>;
    if (!Array.isArray(list)) throw new Error(`AAUTH_VERIFIERS_FILE ${file}: a JSON list is required`);
    for (const v of list) {
      if (!v?.name || !v?.url) throw new Error(`AAUTH_VERIFIERS_FILE ${file}: each verifier needs name and url`);
      if (out.some((o) => o.name === v.name)) continue;
      out.push({ name: v.name, url: v.url, token: tokenFrom(v.tokenFile, undefined) });
    }
  }
  return out;
}

const endpoint = (v: Verifier) => new URL('aauth/verification-policy', v.url.endsWith('/') ? v.url : `${v.url}/`).href;
const auth = (v: Verifier): Record<string, string> => (v.token ? { authorization: `Bearer ${v.token}` } : {});
const errorOf = (status: number, data: unknown) =>
  `${status} ${typeof data === 'object' && data && 'error' in data ? String((data as { error: unknown }).error) : ''}`.trim();

function judge(v: Verifier, policy: VerificationPolicy, status: number, data: unknown): VerifierState {
  const checkedAt = new Date().toISOString();
  const reported = status === 200 ? asPolicy(pick(data)) : null;
  if (reported && samePolicy(reported, policy)) return { name: v.name, url: v.url, state: 'applied', reported, checkedAt };
  return {
    name: v.name, url: v.url, state: 'stale', checkedAt,
    ...(reported ? { reported, error: 'reports a different policy' } : { error: status === 200 ? 'answered no policy' : errorOf(status, data) }),
  };
}

// A verifier answers the policy object; extra members (its own bookkeeping) are ignored.
function pick(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const d = data as Record<string, unknown>;
  return { signatureWindowSeconds: d.signatureWindowSeconds, requireNonce: d.requireNonce, requireAlg: d.requireAlg };
}

async function call(op: () => Promise<{ status: number; data: unknown }>) {
  try { return await op(); } catch (e) { return { status: 0, data: { error: e instanceof Error ? e.message : String(e) } }; }
}

export class VerificationPolicyStore {
  private policy: VerificationPolicy;
  constructor(initial: VerificationPolicy, private readonly verifiers: () => Verifier[], private readonly http: PolicyHttp = axiosPolicyHttp) {
    this.policy = { ...initial };
  }
  current(): VerificationPolicy { return { ...this.policy }; }

  /** Each verifier's state against the policy in force, read now. */
  async status(): Promise<VerifierState[]> {
    return Promise.all(this.verifiers().map(async (v) => {
      const r = await call(() => this.http.get(endpoint(v), auth(v)));
      return judge(v, this.policy, r.status, r.data);
    }));
  }

  /** Sets the policy and pushes it to every verifier; the policy holds whatever they answer. */
  async set(next: VerificationPolicy): Promise<VerifierState[]> {
    this.policy = { ...next };
    return Promise.all(this.verifiers().map(async (v) => {
      const r = await call(() => this.http.put(endpoint(v), this.policy, auth(v)));
      return judge(v, this.policy, r.status, r.data);
    }));
  }
}

export function mountAauthVerificationPolicy(app: Express, store: VerificationPolicyStore): void {
  app.get('/api/aauth/verification-policy', async (_req: Request, res: Response) => {
    res.json({ policy: store.current(), bounds: WINDOW_BOUNDS, verifiers: await store.status() });
  });
  app.put('/api/aauth/verification-policy', async (req: Request, res: Response) => {
    const invalid = validPolicy(req.body);
    // § 5.5: out of bounds is 400 and the policy in effect stays.
    if (invalid) return res.status(400).json({ error: invalid, policy: store.current() });
    const verifiers = await store.set(req.body as VerificationPolicy);
    res.json({ policy: store.current(), bounds: WINDOW_BOUNDS, verifiers });
  });
}
