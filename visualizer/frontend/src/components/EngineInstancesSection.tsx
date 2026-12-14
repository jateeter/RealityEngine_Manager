import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { EngineInstance } from '../types';
import { RUNTIME_COLOURS } from './EngineSwitcher';

/** Broadcast when an instance is added or stopped, so the engine dropdown refreshes at once. */
export const ENGINES_CHANGED_EVENT = 're:engines-changed';

// What the CI launch hook starts (RealityEngine_CI#963): Rust and Go, voters
// since 2026-12-09 (RealityEngine_CI#839), which have no start.sh of their own.
// C++, LSP and Scala start and stop with their universe.
const LOADABLE: Array<{ runtime: string; label: string }> = [
  { runtime: 'rust', label: 'Rust' },
  { runtime: 'go', label: 'Go' },
];

function errorText(e: unknown): string {
  const anyE = e as { response?: { data?: { error?: string } }; message?: string };
  return anyE.response?.data?.error ?? anyE.message ?? String(e);
}

/**
 * Visualizer Settings › Engine instances (RealityEngine_Manager#390): add a
 * Rust or Go engine to the running universe, or stop one. Manager builds and
 * spawns nothing: the backend calls CI's launch hook, which builds through CI
 * and registers the instance in the instance registry as a voter.
 */
export function EngineInstancesSection({ open }: { open: boolean }) {
  const [instances, setInstances] = useState<EngineInstance[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setInstances((await api.getEngines()).instances);
    } catch { /* backend offline: the dropdown says so */ }
  }, []);

  useEffect(() => { if (open) void refresh(); }, [open, refresh]);

  const run = async (label: string, action: () => Promise<string>) => {
    setBusy(label); setError(null); setNotice(null);
    try {
      setNotice(await action());
      window.dispatchEvent(new CustomEvent(ENGINES_CHANGED_EVENT));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  const add = (runtime: string, label: string) => run(`add-${runtime}`, async () => {
    const inst = await api.addEngineInstance(runtime);
    return `${inst.id} started as a voter (${label}).`;
  });
  const stop = (id: string) => run(`stop-${id}`, async () => {
    await api.removeEngineInstance(id);
    return `${id} stopped and removed from the instance registry.`;
  });

  // Keyed on the runtime, not the role: rust and go register without one.
  const loaded = instances.filter(inst => LOADABLE.some(l => l.runtime === inst.runtime));

  return (
    <section className="settings-section" data-testid="settings-engine-instances">
      <h3 className="settings-section-title">Engine instances</h3>
      <p className="settings-hint">
        Rust and Go engines vote with C++, LSP and Scala (quorum 5-of-5). CI builds and starts them;
        stopping one leaves a universe that cannot form the regression quorum.
      </p>
      <div className="settings-field settings-field--row">
        {LOADABLE.map(({ runtime, label }) => (
          <button
            key={runtime}
            type="button"
            className="settings-button"
            data-testid={`engine-add-${runtime}`}
            disabled={busy !== null}
            onClick={() => { void add(runtime, label); }}
            style={{ borderColor: RUNTIME_COLOURS[runtime] }}
          >
            {busy === `add-${runtime}` ? `Building and starting ${label}…` : `Add ${label} engine`}
          </button>
        ))}
      </div>
      {loaded.length > 0 && (
        <ul className="engine-instance-list">
          {loaded.map(inst => (
            <li key={inst.id} data-testid={`engine-instance-${inst.id}`}>
              <span>{inst.id}</span>
              <span className="settings-hint">{inst.status}</span>
              <button
                type="button"
                className="settings-button"
                data-testid={`engine-stop-${inst.id}`}
                disabled={busy !== null}
                onClick={() => { void stop(inst.id); }}
              >
                {busy === `stop-${inst.id}` ? 'Stopping…' : 'Stop'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {notice && <p className="settings-hint" role="status">{notice}</p>}
      {error && <p className="settings-error" role="alert" data-testid="engine-instance-error">{error}</p>}
    </section>
  );
}
