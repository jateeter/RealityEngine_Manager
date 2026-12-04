// The Universe view: every instance the instance registry holds, voters and
// followers, side by side, and the universe's shared services.
//
//   Engines      a card per instance: status, clocks, corpus, PE step, input-space fill
//   Corpus       each instance's machine corpus as loaded, matched by machine name
//   Input space  each PE's assembled input space, its sources, where engines differ
//   Reality events  each RE's active and just-matched events, its ISRE history
//   localAI      localAIStack's RAG collections, agent graph and OpenClaw agents
//
// Read only. Engines in a deployment commonly carry different corpora, so
// differences are marked, never judged.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ViewNav } from '../components/ViewNav';
import { LocalAIPanel } from '../localai/LocalAIPanel';
import { InputSpaceStrip } from './InputSpaceStrip';
import {
  corpusRows, differingCells, universeApi,
  type InstanceSummary, type MachineRow, type Perception, type Summary,
} from './universeApi';
import './UniverseView.css';

type Tab = 'corpus' | 'input' | 'events' | 'localai';
const TABS: { tab: Tab; label: string }[] = [
  { tab: 'corpus', label: 'Corpus' },
  { tab: 'input', label: 'Input space' },
  { tab: 'events', label: 'Reality events' },
  { tab: 'localai', label: 'localAI' },
];
const POLL_MS = 5_000;
const MAX_ROWS = 400;
const n = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v.toLocaleString());
const region = (r: { offset: number; length: number } | null) => (r ? `[${r.offset}:${r.offset + r.length}]` : '—');

const Card: React.FC<{ inst: InstanceSummary; on: boolean; toggle: () => void }> = ({ inst, on, toggle }) => {
  const running = !inst.status || inst.status === 'running';
  const top = Object.entries(inst.machines?.byCategory ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
  return (
    <div className={`uv-card${on ? ' is-on' : ''}${running ? '' : ' is-down'}`} data-testid={`uv-card-${inst.id}`}>
      <label className="uv-card-head">
        <input type="checkbox" checked={on} onChange={toggle} disabled={!running} aria-label={`compare ${inst.id}`} />
        <strong>{inst.id}</strong>
        <span className={`uv-role uv-role-${inst.role}`}>{inst.role}</span>
        <span className="uv-muted">{inst.status ?? 'running'}</span>
      </label>
      {running && (
        <dl className="uv-facts">
          <dt>machines</dt><dd>{n(inst.machines?.count)}</dd>
          <dt>RE step</dt><dd>{n(inst.re?.clock?.step)}</dd>
          <dt>lamport</dt><dd>{n(inst.re?.clock?.lamport)}</dd>
          <dt>active events</dt><dd>{n(inst.re?.activeEvents)}</dd>
          <dt>just matched</dt><dd>{n(inst.re?.justMatched)}</dd>
          <dt>PE step</dt><dd>{n(inst.pe?.globalStep)}</dd>
          <dt>input cells set</dt><dd>{inst.pe ? `${n(inst.pe.cellsSet)} / ${n(inst.pe.dimension)}` : '—'}</dd>
          <dt>PE sources</dt><dd>{n(inst.pe?.sources)}{inst.pe?.auto?.running ? ' · auto' : ''}</dd>
        </dl>
      )}
      {top.length > 0 && <div className="uv-cats">{top.map(([c, k]) => <span key={c}>{c} {k}</span>)}</div>}
      {inst.errors.length > 0 && <div className="uv-warn" title={inst.errors.join('\n')}>{inst.errors.length} read{inst.errors.length > 1 ? 's' : ''} failed</div>}
    </div>
  );
};

export const UniverseView: React.FC = () => {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('corpus');
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [machines, setMachines] = useState<Record<string, MachineRow[]>>({});
  const [machineErrors, setMachineErrors] = useState<Record<string, string>>({});
  const [perception, setPerception] = useState<Record<string, Perception>>({});
  const [perceptionErrors, setPerceptionErrors] = useState<Record<string, string>>({});
  const [live, setLive] = useState(true);
  const [filter, setFilter] = useState('');
  const [onlyDiffer, setOnlyDiffer] = useState(false);

  const instances = summary?.instances ?? [];
  const running = instances.filter(i => !i.status || i.status === 'running');
  // Every running instance is compared until the operator picks.
  const selected = useMemo(() => running.filter(i => (chosen ?? running.map(r => r.id)).includes(i.id)).map(i => i.id),
    [running, chosen]);
  const toggle = (id: string) => setChosen(prev => {
    const cur = prev ?? running.map(r => r.id);
    return cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id];
  });

  const refreshSummary = useCallback(async () => {
    try { setSummary(await universeApi.summary()); setError(null); } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => {
    void refreshSummary();
    if (!live) return;
    const t = setInterval(() => { void refreshSummary(); }, POLL_MS);
    return () => clearInterval(t);
  }, [refreshSummary, live]);

  const loadMachines = useCallback(async (ids: string[]) => {
    const got = await Promise.all(ids.map(async id => {
      try { return [id, (await universeApi.machines(id)).machines, null] as const; }
      catch (e: any) { return [id, null, String(e.message)] as const; }
    }));
    setMachines(prev => { const next = { ...prev }; for (const [id, m] of got) if (m) next[id] = m; return next; });
    setMachineErrors(Object.fromEntries(got.filter(g => g[2]).map(g => [g[0], g[2] as string])));
  }, []);

  const loadPerception = useCallback(async (ids: string[]) => {
    const got = await Promise.all(ids.map(async id => {
      try { return [id, await universeApi.perception(id), null] as const; }
      catch (e: any) { return [id, null, String(e.message)] as const; }
    }));
    setPerception(prev => { const next = { ...prev }; for (const [id, p] of got) if (p) next[id] = p; return next; });
    setPerceptionErrors(Object.fromEntries(got.filter(g => g[2]).map(g => [g[0], g[2] as string])));
  }, []);

  const selKey = selected.join(',');
  useEffect(() => {
    if (!selected.length) return;
    // Machine names label the events too.
    if (tab === 'corpus' || tab === 'events') void loadMachines(selected);
    if (tab !== 'input' && tab !== 'events') return;
    void loadPerception(selected);
    if (!live) return;
    const t = setInterval(() => { void loadPerception(selected); }, POLL_MS);
    return () => clearInterval(t);
  }, [tab, selKey, live, loadMachines, loadPerception]); // eslint-disable-line react-hooks/exhaustive-deps

  const corpus = useMemo(() => corpusRows(Object.fromEntries(selected.filter(id => machines[id]).map(id => [id, machines[id]]))),
    [machines, selKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownRows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return corpus.filter(r => (!onlyDiffer || r.differs) && (!f || r.name.toLowerCase().includes(f) || r.category.toLowerCase().includes(f)));
  }, [corpus, filter, onlyDiffer]);

  const differs = useMemo(() => {
    const per: Record<string, [number, number][]> = {};
    for (const id of selected) { const p = perception[id]?.pe; if (p && !p.truncated) per[id] = p.cells; }
    return differingCells(per);
  }, [perception, selKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="uv-root" data-testid="universe-view">
      <header className="uv-header">
        <ViewNav />
        <h1>Universe</h1>
        <span className="uv-muted">{instances.length} instance{instances.length === 1 ? '' : 's'} in the instance registry
          {summary ? ` · read ${new Date(summary.at).toLocaleTimeString()}` : ''}</span>
        <label className="uv-live"><input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} /> live</label>
      </header>
      {error && <div className="uv-error">The universe could not be read: {error}</div>}

      <section className="uv-cards" data-testid="uv-cards">
        {instances.map(i => <Card key={i.id} inst={i} on={selected.includes(i.id)} toggle={() => toggle(i.id)} />)}
        {summary && instances.length === 0 && <div className="uv-muted">The instance registry holds no instances.</div>}
      </section>

      <nav className="uv-tabs" role="tablist">
        {TABS.map(t => (
          <button key={t.tab} role="tab" aria-selected={tab === t.tab} className={tab === t.tab ? 'is-active' : ''}
            data-testid={`uv-tab-${t.tab}`} onClick={() => setTab(t.tab)}>{t.label}</button>
        ))}
        {tab !== 'localai' && <span className="uv-muted">comparing {selected.join(', ') || 'nothing — tick an engine'}</span>}
      </nav>

      {tab === 'corpus' && (
        <section className="uv-section" data-testid="uv-corpus">
          <div className="uv-filters">
            <input placeholder="filter by machine or category" value={filter} onChange={e => setFilter(e.target.value)} />
            <label><input type="checkbox" checked={onlyDiffer} onChange={e => setOnlyDiffer(e.target.checked)} /> only where the engines differ</label>
            <button onClick={() => void loadMachines(selected)}>Reload</button>
            <span className="uv-muted">{corpus.length} machines · {corpus.filter(r => r.differs).length} differ
              {shownRows.length > MAX_ROWS ? ` · first ${MAX_ROWS} of ${shownRows.length} shown` : ''}</span>
          </div>
          {Object.entries(machineErrors).map(([id, e]) => <div key={id} className="uv-warn">{id}: {e}</div>)}
          <table className="uv-grid">
            <thead><tr><th>machine</th><th>category</th><th>input</th><th>output</th>
              {selected.map(id => <th key={id} title="active events · just matched">{id}</th>)}</tr></thead>
            <tbody>
              {shownRows.slice(0, MAX_ROWS).map(r => (
                <tr key={r.key} className={r.differs ? 'is-differ' : ''}>
                  <td>{r.name}</td><td className="uv-muted">{r.category}</td>
                  <td>{region(r.input)}</td><td>{region(r.output)}</td>
                  {selected.map(id => {
                    const m = r.per[id];
                    return <td key={id} className={m ? '' : 'uv-absent'}>
                      {m ? <>✓ <span className="uv-muted">{m.activeEvents}{m.justMatched ? ` · ${m.justMatched}★` : ''}</span></> : 'absent'}
                    </td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'input' && (
        <section className="uv-section" data-testid="uv-input">
          <p className="uv-hint">Each PE's assembled input space, binned to the strip: a lit bar is a set cell, its height the value.
            Beneath it, the PE's source regions (dim when inactive){selected.length > 1 ? '; in amber, the cells where the compared engines differ' : ''}.</p>
          {selected.map(id => {
            const p = perception[id];
            return (
              <div key={id} className="uv-row">
                <div className="uv-row-head"><strong>{id}</strong>
                  {p?.pe && <span className="uv-muted">step {n(p.pe.globalStep)} · {n(p.pe.set)} of {n(p.pe.dimension)} cells set · {p.pe.sources.length} sources · {p.pe.matchAlgorithm}
                    {p.pe.truncated ? ' · too many set cells to compare' : ''}</span>}
                </div>
                {perceptionErrors[id] && <div className="uv-warn">{perceptionErrors[id]}</div>}
                {p?.peError && <div className="uv-warn">PE: {p.peError}</div>}
                {p?.pe && <InputSpaceStrip testId={`uv-strip-${id}`} dimension={p.pe.dimension} cells={p.pe.cells}
                  sources={p.pe.sources} differs={selected.length > 1 ? differs : undefined} />}
              </div>
            );
          })}
        </section>
      )}

      {tab === 'events' && (
        <section className="uv-section uv-columns" data-testid="uv-events">
          {selected.map(id => {
            const p = perception[id];
            const events = p?.re.activeEvents ?? [];
            const matched = events.filter(e => e.justMatched);
            const perMachine = Object.entries(events.reduce<Record<string, number>>((a, e) => { a[e.machineId] = (a[e.machineId] ?? 0) + 1; return a; }, {}))
              .sort((a, b) => b[1] - a[1]);
            const names = Object.fromEntries((machines[id] ?? []).map(m => [m.id, m.name]));
            return (
              <div key={id} className="uv-col" data-testid={`uv-events-${id}`}>
                <h3>{id}</h3>
                {p?.reError && <div className="uv-warn">RE: {p.reError}</div>}
                <div className="uv-muted">{events.length} active · {matched.length} just matched · ISRE history {n(p?.re.isreHistoryTotal)}</div>
                <h4>Just matched</h4>
                {matched.length ? <ul>{matched.slice(0, 50).map((e, k) =>
                  <li key={k}>★ {names[e.machineId] ?? e.machineId} <span className="uv-muted">{e.sequenceId} / {e.eventId}</span></li>)}</ul>
                  : <div className="uv-muted">none this step</div>}
                <h4>Active events by machine</h4>
                <ul>{perMachine.slice(0, 40).map(([m, k]) => <li key={m}>{names[m] ?? m} <span className="uv-muted">{k}</span></li>)}</ul>
                {(p?.re.isreHistory.length ?? 0) > 0 && <>
                  <h4>Latest ISRE entries</h4>
                  <pre className="uv-pre">{p!.re.isreHistory.slice(-8).map(h => JSON.stringify(h)).join('\n')}</pre>
                </>}
              </div>
            );
          })}
        </section>
      )}

      {tab === 'localai' && <section className="uv-section uv-localai"><LocalAIPanel /></section>}
    </div>
  );
};
