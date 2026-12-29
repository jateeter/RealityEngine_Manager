import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY, VerificationPolicyStore, policyFromEnv, validPolicy, verifiersFromEnv,
  type PolicyHttp, type VerificationPolicy,
} from '../aauth/verificationPolicy.js';

// A stub verifier serving PUT/GET /aauth/verification-policy as the lifecycle does (lass#82).
class Stub {
  policy: VerificationPolicy = { ...DEFAULT_POLICY };
  token = 'policy-token'; down = false; ignoresPut = false; seen: string[] = [];
  http(): PolicyHttp {
    const gate = (h: Record<string, string>) => (h.authorization === `Bearer ${this.token}` ? null : { status: 401, data: { error: 'unauthorized' } });
    return {
      get: async (url, h) => { this.seen.push(`GET ${url}`); if (this.down) throw new Error('ECONNREFUSED'); return gate(h) ?? { status: 200, data: { ...this.policy } }; },
      put: async (url, body, h) => {
        this.seen.push(`PUT ${url}`);
        if (this.down) throw new Error('ECONNREFUSED');
        const g = gate(h); if (g) return g;
        if (!this.ignoresPut) this.policy = { ...(body as VerificationPolicy) };
        return { status: 200, data: { ...this.policy } };
      },
    };
  }
}
const lifecycle = (token = 'policy-token') => [{ name: 'lifecycle', url: 'https://lifecycle.test:8443/', token }];

describe('AAuth verification policy (AAUTH_PROFILE § 5.5)', () => {
  it('holds the § 5.5 bounds and refuses unknown fields', () => {
    expect(validPolicy(DEFAULT_POLICY)).toBeNull();
    expect(validPolicy({ ...DEFAULT_POLICY, signatureWindowSeconds: 3600 })).toBeNull();
    expect(validPolicy({ ...DEFAULT_POLICY, signatureWindowSeconds: 0 })).toMatch(/\[1, 3600\]/);
    expect(validPolicy({ ...DEFAULT_POLICY, signatureWindowSeconds: 3601 })).toMatch(/\[1, 3600\]/);
    expect(validPolicy({ ...DEFAULT_POLICY, signatureWindowSeconds: 60.5 })).toMatch(/integer/);
    expect(validPolicy({ ...DEFAULT_POLICY, requireNonce: 'yes' })).toMatch(/requireNonce/);
    expect(validPolicy({ signatureWindowSeconds: 60 })).toMatch(/requireNonce/);
    expect(validPolicy({ ...DEFAULT_POLICY, window: 1 })).toMatch(/unknown/);
  });

  it('takes its boot value from RE_AAUTH_*, defaulting to the profile', () => {
    expect(policyFromEnv({})).toEqual(DEFAULT_POLICY);
    expect(policyFromEnv({ RE_AAUTH_SIGNATURE_WINDOW_SECONDS: '120', RE_AAUTH_REQUIRE_NONCE: 'true', RE_AAUTH_REQUIRE_ALG: '0' }))
      .toEqual({ signatureWindowSeconds: 120, requireNonce: true, requireAlg: false });
    expect(policyFromEnv({ RE_AAUTH_SIGNATURE_WINDOW_SECONDS: '0' })).toHaveProperty('error');
  });

  it('pushes to the verifier and shows applied only on a matching read-back', async () => {
    const v = new Stub();
    const store = new VerificationPolicyStore(DEFAULT_POLICY, () => lifecycle(), v.http());
    const next = { signatureWindowSeconds: 30, requireNonce: true, requireAlg: false };
    const [s] = await store.set(next);
    expect(s).toMatchObject({ name: 'lifecycle', state: 'applied', reported: next });
    expect(v.seen).toEqual(['PUT https://lifecycle.test:8443/aauth/verification-policy']);
    expect(store.current()).toEqual(next);
  });

  it('shows a verifier that does not take the change as stale, never applied', async () => {
    const v = new Stub(); v.ignoresPut = true;
    const store = new VerificationPolicyStore(DEFAULT_POLICY, () => lifecycle(), v.http());
    const [s] = await store.set({ ...DEFAULT_POLICY, signatureWindowSeconds: 10 });
    expect(s).toMatchObject({ state: 'stale', error: 'reports a different policy', reported: DEFAULT_POLICY });
  });

  it('shows refused and unreachable verifiers as stale with the reason', async () => {
    const refused = new VerificationPolicyStore(DEFAULT_POLICY, () => lifecycle('wrong'), new Stub().http());
    expect((await refused.set(DEFAULT_POLICY))[0]).toMatchObject({ state: 'stale', error: '401 unauthorized' });
    const down = new Stub(); down.down = true;
    const gone = new VerificationPolicyStore(DEFAULT_POLICY, () => lifecycle(), down.http());
    expect((await gone.status())[0]).toMatchObject({ state: 'stale', error: expect.stringContaining('ECONNREFUSED') });
  });

  it('re-reads on status, so a verifier back on its boot value is stale again', async () => {
    const v = new Stub();
    const store = new VerificationPolicyStore(DEFAULT_POLICY, () => lifecycle(), v.http());
    await store.set({ ...DEFAULT_POLICY, signatureWindowSeconds: 45 });
    v.policy = { ...DEFAULT_POLICY }; // the verifier restarted
    expect((await store.status())[0]).toMatchObject({ state: 'stale', reported: DEFAULT_POLICY });
  });

  it('configures the lifecycle from its policy token and others from AAUTH_VERIFIERS_FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aauth-verifiers-'));
    writeFileSync(join(dir, 'lc.token'), 'lc-secret\n');
    writeFileSync(join(dir, 'la.token'), 'la-secret\n');
    writeFileSync(join(dir, 'v.json'), JSON.stringify([{ name: 'localai', url: 'https://localai.test:4000', tokenFile: join(dir, 'la.token') }]));
    expect(verifiersFromEnv({ LIFECYCLE_URL: 'https://lc.test/', LIFECYCLE_AAUTH_POLICY_TOKEN_FILE: join(dir, 'lc.token'), AAUTH_VERIFIERS_FILE: join(dir, 'v.json') }))
      .toEqual([{ name: 'lifecycle', url: 'https://lc.test/', token: 'lc-secret' }, { name: 'localai', url: 'https://localai.test:4000', token: 'la-secret' }]);
    expect(verifiersFromEnv({})).toEqual([]);
  });
});
