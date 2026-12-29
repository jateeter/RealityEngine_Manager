import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { AauthPolicyStatus, AauthVerificationPolicy } from '../types';

function errorText(e: unknown): string {
  const anyE = e as { response?: { data?: { error?: string } }; message?: string };
  return anyE.response?.data?.error ?? anyE.message ?? String(e);
}

/**
 * Visualizer Settings › AAuth verification (RealityEngine_CI
 * docs/AAUTH_PROFILE.md § 5.5; owner, 2026-12-29): the signature window and
 * whether `nonce` and `alg` are required of other signers. Manager pushes each
 * change to every suite verifier and shows each one's acknowledgement; a
 * verifier that does not report the policy in force is stale, never applied.
 */
export function AauthVerificationSection({ open }: { open: boolean }) {
  const [status, setStatus] = useState<AauthPolicyStatus | null>(null);
  const [draft, setDraft] = useState<AauthVerificationPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await api.getAauthPolicy();
      setStatus(s);
      setDraft(s.policy);
    } catch { /* backend offline */ }
  }, []);

  useEffect(() => { if (open) void refresh(); }, [open, refresh]);

  const apply = async () => {
    if (!draft) return;
    setBusy(true); setError(null);
    try {
      const s = await api.setAauthPolicy(draft);
      setStatus(s); setDraft(s.policy);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const bounds = status?.bounds ?? { min: 1, max: 3600 };
  const w = draft?.signatureWindowSeconds ?? 60;
  const windowValid = Number.isInteger(w) && w >= bounds.min && w <= bounds.max;
  const changed = !!(draft && status) && JSON.stringify(draft) !== JSON.stringify(status.policy);
  const strict = !!draft && (draft.requireNonce || draft.requireAlg);

  return (
    <section className="settings-section" data-testid="settings-aauth-verification">
      <h3 className="settings-section-title">AAuth verification</h3>
      <p className="settings-hint">
        How suite verifiers check signed agent requests. The window bounds each request's <code>created</code> time;
        the suite's own signers always send <code>nonce</code> and <code>alg</code>. Changes apply without a restart.
      </p>
      {draft && (
        <>
          <div className="settings-field settings-field--row">
            <label htmlFor="aauth-window">Signature window (seconds, ±)</label>
            <input id="aauth-window" type="number" min={bounds.min} max={bounds.max} step={1} value={w}
              disabled={busy} onChange={(e) => setDraft({ ...draft, signatureWindowSeconds: Number(e.target.value) })} />
          </div>
          <div className="settings-field settings-field--row">
            <label htmlFor="aauth-nonce">Require <code>nonce</code> of other signers</label>
            <input id="aauth-nonce" type="checkbox" className="settings-checkbox" checked={draft.requireNonce}
              disabled={busy} onChange={(e) => setDraft({ ...draft, requireNonce: e.target.checked })} />
          </div>
          <div className="settings-field settings-field--row">
            <label htmlFor="aauth-alg">Require <code>alg</code> of other signers</label>
            <input id="aauth-alg" type="checkbox" className="settings-checkbox" checked={draft.requireAlg}
              disabled={busy} onChange={(e) => setDraft({ ...draft, requireAlg: e.target.checked })} />
          </div>
          {!windowValid && <p className="settings-error" role="alert">The window must be a whole number from {bounds.min} to {bounds.max}.</p>}
          {strict && (
            <p className="settings-hint" data-testid="aauth-strict-warning">
              Requiring a parameter refuses every peer that omits it, draft-00 conforming peers included. Certification runs with both off.
            </p>
          )}
          <button type="button" className="settings-button" disabled={busy || !windowValid || !changed} onClick={() => { void apply(); }}>
            Apply to verifiers
          </button>
        </>
      )}
      {error && <p className="settings-error" role="alert">{error}</p>}
      <h4 className="settings-section-subtitle">Verifiers</h4>
      <ul className="engine-instance-list" data-testid="aauth-verifiers">
        {status && status.verifiers.length === 0 && <li className="settings-hint">No verifier is configured.</li>}
        {status?.verifiers.map((v) => (
          <li key={v.name} data-testid={`aauth-verifier-${v.name}`}>
            <span>{v.name}</span>
            <span className={v.state === 'applied' ? 'settings-hint' : 'settings-error'}>
              {v.state}
            </span>
            {v.error && <span className="settings-hint">{v.error}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
