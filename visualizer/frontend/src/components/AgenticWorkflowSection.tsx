import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { FrameStarterStatus, Machine } from '../types';

type Selection = Array<{ machine: string; sequence?: string }>;
const key = (e: { machine: string; sequence?: string }) => `${e.machine}\u0000${e.sequence ?? ''}`;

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
  const [machines, setMachines] = useState<Machine[]>([]);
  const [pick, setPick] = useState('');
  const [sequence, setSequence] = useState('');

  const refresh = useCallback(async () => {
    try {
      setRows((await api.getFrameStarters()).instances);
    } catch { /* backend offline */ }
  }, []);

  useEffect(() => {
    if (open) api.getAllMachines().then((ms) => setMachines([...ms].sort((a, b) => a.name.localeCompare(b.name)))).catch(() => undefined);
  }, [open]);

  // The selection in force: the PEs' own, shown once when they agree.
  const supported = rows.filter((r) => r.supported);
  const selections = new Set(supported.map((r) => JSON.stringify((r.select ?? []).map(key).sort())));
  const current: Selection = supported[0]?.select ?? [];
  const agree = selections.size <= 1;

  const applySelect = async (next: Selection) => {
    setBusy('select'); setError(null);
    try {
      await api.setFrameSelect(next);
    } catch (e) {
      setError(`frame selection: ${errorText(e)}`);
    } finally {
      setBusy(null);
      await refresh();
    }
  };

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
      <h4 className="settings-section-subtitle">Framed K-lines</h4>
      <p className="settings-hint">
        No K-line is framed unless its machine is selected here (optionally one sequence). The selection applies to
        every PE and takes effect for K-lines that open after it changes; a framed K-line keeps its frame to its close.
      </p>
      {!agree && <p className="settings-error" role="alert">The PEs hold different selections; applying one sets them all.</p>}
      <ul className="engine-instance-list" data-testid="frame-select-list">
        {current.length === 0 && <li className="settings-hint">Nothing is framed.</li>}
        {current.map((e) => (
          <li key={key(e)}>
            <span>{e.machine}{e.sequence ? ` · ${e.sequence}` : ''}</span>
            <button type="button" className="settings-button" disabled={busy !== null}
              aria-label={`stop framing ${e.machine}${e.sequence ? ` ${e.sequence}` : ''}`}
              onClick={() => { void applySelect(current.filter((x) => key(x) !== key(e))); }}>Remove</button>
          </li>
        ))}
      </ul>
      <div className="settings-field settings-field--row">
        <select aria-label="machine to frame" value={pick} disabled={busy !== null} onChange={(ev) => setPick(ev.target.value)}>
          <option value="">Choose a machine…</option>
          {machines.map((m) => <option key={m.id} value={m.name}>{m.name}</option>)}
        </select>
        <input aria-label="sequence (optional)" placeholder="sequence (optional)" value={sequence}
          disabled={busy !== null} onChange={(ev) => setSequence(ev.target.value)} />
        <button type="button" className="settings-button" disabled={busy !== null || !pick}
          onClick={() => {
            const entry = sequence.trim() ? { machine: pick, sequence: sequence.trim() } : { machine: pick };
            if (!current.some((x) => key(x) === key(entry))) void applySelect([...current, entry]);
            setPick(''); setSequence('');
          }}>Frame</button>
      </div>
      <h4 className="settings-section-subtitle">Starters</h4>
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
