import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { FrameStarterStatus } from '../types';

const ROLES: Array<{ value: string; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'self', label: 'Self (its own key)' },
  { value: 'oracle', label: 'Oracle (the shared key)' },
  { value: 'delegate', label: 'Delegate (no key)' },
];

function errorText(e: unknown): string {
  const anyE = e as { response?: { data?: { error?: string } }; message?: string };
  return anyE.response?.data?.error ?? anyE.message ?? String(e);
}

/**
 * Visualizer Settings › Agentic workflow (RealityEngine_CI#972, option A C2):
 * which Perception Engines start K-line frames in the document lifecycle. Each
 * PE holds its own role; Manager switches it through the PE and reads it back,
 * and shows the PE's refusal (no key, no oracle, a sandbox replica) as given.
 */
export function AgenticWorkflowSection({ open }: { open: boolean }) {
  const [rows, setRows] = useState<FrameStarterStatus[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRows((await api.getFrameStarters()).instances);
    } catch { /* backend offline */ }
  }, []);

  useEffect(() => { if (open) void refresh(); }, [open, refresh]);

  const oracles = rows.filter(r => r.supported && r.starter === 'oracle').map(r => r.id);

  const set = async (row: FrameStarterStatus, role: string, oracle: string | null) => {
    setBusy(row.id); setError(null);
    try {
      await api.setFrameStarter(row.id, role, role === 'delegate' ? oracle : null);
    } catch (e) {
      setError(`${row.id}: ${errorText(e)}`);
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  return (
    <section className="settings-section" data-testid="settings-agentic-workflow">
      <h3 className="settings-section-title">Agentic workflow</h3>
      <p className="settings-hint">
        A Perception Engine that starts frames opens one in the document lifecycle for each K-line its
        instance opens. Self uses the instance's own key; an oracle holds the shared key and records
        its delegates' agreement. A delegate starts nothing itself.
      </p>
      <ul className="engine-instance-list">
        {rows.map(row => (
          <li key={row.id} data-testid={`frame-starter-${row.id}`}>
            <span>{row.id}</span>
            {row.supported ? (
              <>
                <select
                  aria-label={`${row.id} frame starter`}
                  value={row.starter}
                  disabled={busy !== null}
                  onChange={e => { void set(row, e.target.value, row.oracle ?? oracles[0] ?? null); }}
                >
                  {ROLES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
                {row.starter === 'delegate' && (
                  <select
                    aria-label={`${row.id} oracle`}
                    value={row.oracle ?? ''}
                    disabled={busy !== null}
                    onChange={e => { void set(row, 'delegate', e.target.value); }}
                  >
                    {rows.filter(r => r.id !== row.id).map(r => <option key={r.id} value={r.id}>{r.id}</option>)}
                  </select>
                )}
                {row.counts && row.starter !== 'off' && (
                  <span className="settings-hint">
                    {row.starter === 'delegate'
                      ? `${row.counts.undelivered} undelivered`
                      : `${row.counts.started} started · ${row.counts.closed} closed` +
                        (row.starter === 'oracle' ? ` · ${row.counts.concurrences} concur · ${row.counts.divergences} diverge` : '')}
                    {row.counts.errors > 0 ? ` · ${row.counts.errors} errors` : ''}
                  </span>
                )}
              </>
            ) : (
              <span className="settings-hint">unsupported</span>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="settings-error" role="alert" data-testid="frame-starter-error">{error}</p>}
    </section>
  );
}
