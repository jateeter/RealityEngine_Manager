import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useVisualizerStore } from '../store';
import type { Machine } from '../types';
import { classifyMachine, DOMAINS, DOMAIN_ORDER } from './machineDomains';
import type { DomainId } from './machineDomains';
import { NO_ENGINE, withPresence } from '../machineSelection';
import type { SelectedMachine } from '../machineSelection';
import { useOnEngineSwitch } from '../hooks/useOnEngineSwitch';

/**
 * Visualizer Settings › Machines (RealityEngine_Manager#390): a select-many of
 * the active engine's machine registry. The selection decides which machines
 * every visualization views and is driven by; it is kept per engine instance
 * in the store, and empty means every machine.
 */
export function MachineSelectSection({ open }: { open: boolean }) {
  const activeEngineId = useVisualizerStore(s => s.activeEngineId);
  const selections = useVisualizerStore(s => s.machineSelections);
  const setMachineSelection = useVisualizerStore(s => s.setMachineSelection);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [engineSwitches, setEngineSwitches] = useState(0);
  useOnEngineSwitch(() => setEngineSwitches(n => n + 1));

  // The options follow the active engine: reloaded when the dialog opens and
  // on every engine switch.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    api.getAllMachines()
      .then(list => { if (!cancelled) { setMachines(list); setError(null); } })
      .catch(e => { if (!cancelled) setError(`Could not read the engine's machines: ${e.message ?? e}`); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, engineSwitches, activeEngineId]);

  const selection: SelectedMachine[] = selections[activeEngineId ?? NO_ENGINE] ?? [];
  const selectedSet = useMemo(() => new Set(selection.map(m => m.id)), [selection]);
  const absent = useMemo(
    () => withPresence(selection, machines).filter(m => !m.present),
    [selection, machines],
  );

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const byDomain = new Map<DomainId, Machine[]>();
    for (const m of machines) {
      if (q && !`${m.name} ${m.id}`.toLowerCase().includes(q)) continue;
      const d = classifyMachine(m).domain;
      if (!byDomain.has(d)) byDomain.set(d, []);
      byDomain.get(d)!.push(m);
    }
    return DOMAIN_ORDER
      .filter(d => byDomain.has(d))
      .map(d => ({ domain: d, label: DOMAINS[d].label, machines: byDomain.get(d)!.sort((a, b) => a.name.localeCompare(b.name)) }));
  }, [machines, query]);

  const visible = useMemo(() => groups.flatMap(g => g.machines), [groups]);

  const commit = (next: SelectedMachine[]) => setMachineSelection(next);
  const toggle = (m: { id: string; name: string }) => commit(
    selectedSet.has(m.id) ? selection.filter(s => s.id !== m.id) : [...selection, { id: m.id, name: m.name }],
  );
  const toggleDomain = (list: Machine[], on: boolean) => {
    const ids = new Set(list.map(m => m.id));
    const kept = selection.filter(s => !ids.has(s.id));
    commit(on ? [...kept, ...list.map(m => ({ id: m.id, name: m.name }))] : kept);
  };
  // "Select all" adds what the search shows; "Clear" empties the selection,
  // which means every machine is in view.
  const selectAll = () => {
    const have = new Set(selection.map(s => s.id));
    commit([...selection, ...visible.filter(m => !have.has(m.id)).map(m => ({ id: m.id, name: m.name }))]);
  };
  const clear = () => commit([]);

  return (
    <section className="settings-section" data-testid="settings-machine-select">
      <h3 className="settings-section-title">Machines</h3>
      <p className="settings-hint" data-testid="machine-select-summary">
        {selection.length === 0
          ? `Every machine on ${activeEngineId ?? 'the active engine'} is in view (${machines.length}). Select machines to narrow every visualization to them.`
          : `${selection.length - absent.length} of ${machines.length} machines in view on ${activeEngineId ?? 'the active engine'}.`}
      </p>
      <div className="settings-field settings-field--row">
        <input
          type="search"
          className="settings-search"
          placeholder="Search machines"
          aria-label="Search machines"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <button type="button" className="settings-button" onClick={selectAll} disabled={!visible.length}>
          Select all
        </button>
        <button type="button" className="settings-button" onClick={clear} disabled={!selection.length}>
          Clear
        </button>
      </div>
      {loading && <p className="settings-hint">Loading machines…</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}

      {absent.length > 0 && (
        <fieldset className="machine-select-group" data-testid="machine-select-absent">
          <legend>Not on {activeEngineId ?? 'this engine'}</legend>
          {absent.map(m => (
            <label key={m.id} className="machine-select-option machine-select-option--absent"
              title="Selected, but the active engine does not hold it. It stays selected and comes back into view when the engine holds it.">
              <input type="checkbox" checked onChange={() => toggle(m)} />
              <span>{m.name}</span>
              <span className="machine-select-absent-mark">absent</span>
            </label>
          ))}
        </fieldset>
      )}

      <div className="machine-select-list" role="group" aria-label="Machines">
        {groups.map(g => {
          const chosen = g.machines.filter(m => selectedSet.has(m.id)).length;
          return (
            <fieldset key={g.domain} className="machine-select-group" data-testid={`machine-select-domain-${g.domain}`}>
              <legend>
                <label>
                  <input
                    type="checkbox"
                    aria-label={`Select every ${g.label} machine`}
                    checked={chosen === g.machines.length}
                    ref={el => { if (el) el.indeterminate = chosen > 0 && chosen < g.machines.length; }}
                    onChange={e => toggleDomain(g.machines, e.target.checked)}
                  />
                  {g.label} <span className="settings-hint">({chosen}/{g.machines.length})</span>
                </label>
              </legend>
              {g.machines.map(m => (
                <label key={m.id} className="machine-select-option">
                  <input
                    type="checkbox"
                    data-testid={`machine-select-${m.id}`}
                    checked={selectedSet.has(m.id)}
                    onChange={() => toggle(m)}
                  />
                  <span>{m.name}</span>
                </label>
              ))}
            </fieldset>
          );
        })}
      </div>
    </section>
  );
}
