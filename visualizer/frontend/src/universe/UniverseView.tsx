// Universe view (RealityEngine_Manager#393): read-only side-by-side view of
// every engine in the instance registry — engines (with per-card hidden-by-
// default exposable domain tree navigator), corpus comparison, PE input space
// strips with differing-cell markers, RE reality events & ISRE history, and
// the relocated localAI panel (#298).

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ViewNav } from '../components/ViewNav';
import { DomainTreeToggleButton } from '../components/DomainTreeToggle';
import { useDomainTreeVisibility } from '../hooks/useDomainTreeVisibility';
import { LocalAIPanel } from '../localai/LocalAIPanel';
import {
  buildCorpusComparison,
  findInputSpaceDiffCells,
  formatRegion,
  groupMachinesByDomain,
} from './comparison';
import {
  universeApi,
  type UniverseInstanceSummary,
  type UniverseMachinesResponse,
  type UniverseOverviewResponse,
  type UniversePerceptionResponse,
} from './universeApi';
import './UniverseView.css';

type UniverseSectionTab = 'all' | 'corpus' | 'input-space' | 'reality-events' | 'localai';

const STRIP_DISPLAY_LIMIT = 128;

interface EngineCardProps {
  instance: UniverseInstanceSummary;
  compared: boolean;
  onToggleCompare: (id: string) => void;
  machinesDetail: UniverseMachinesResponse | undefined;
  onRequestMachines: (id: string) => void;
}

const UniverseEngineCard: React.FC<EngineCardProps> = ({
  instance,
  compared,
  onToggleCompare,
  machinesDetail,
  onRequestMachines,
}) => {
  const treeRegionRef = useRef<HTMLDivElement | null>(null);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  // Owner decision (2026-12-29, Manager#393): each engine card carries the
  // shared #493 exposable domain tree navigator, defaulting to HIDDEN on startup.
  const { isTreeVisible, toggleTree } = useDomainTreeVisibility({
    storageKey: `re-viz-universe-card-tree-${instance.id}`,
    defaultVisible: false,
    treeRegionRef,
    toggleRef: toggleBtnRef,
    enableShortcut: false,
  });

  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});
  const controlsId = `universe-domain-tree-${instance.id}`;

  useEffect(() => {
    if (isTreeVisible && instance.running && !machinesDetail) {
      onRequestMachines(instance.id);
    }
  }, [isTreeVisible, instance.id, instance.running, machinesDetail, onRequestMachines]);

  const domainGroups = useMemo(
    () => groupMachinesByDomain(machinesDetail?.machines ?? []),
    [machinesDetail],
  );

  const categoryEntries = Object.entries(instance.machinesByCategory).sort(([a], [b]) => a.localeCompare(b));

  return (
    <article
      className={`universe-engine-card${compared ? ' is-compared' : ''}${instance.running ? '' : ' is-stopped'}`}
      data-testid={`universe-engine-card-${instance.id}`}
    >
      <div className="universe-card-top">
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: instance.running ? 'pointer' : 'not-allowed' }}>
          <input
            type="checkbox"
            checked={compared}
            disabled={!instance.running}
            onChange={() => onToggleCompare(instance.id)}
            data-testid={`universe-compare-${instance.id}`}
            aria-label={`Compare ${instance.id}`}
          />
          <strong style={{ fontSize: 13 }}>{instance.id}</strong>
        </label>
        <span className="universe-badge universe-badge-runtime">{instance.runtime}</span>
        <span className="universe-badge universe-badge-role">{instance.role}</span>
        <span className={`universe-badge ${instance.running ? 'universe-badge-status-running' : 'universe-badge-status-stopped'}`}>
          {instance.status}
        </span>
      </div>

      <div className="universe-metrics-grid">
        <span>RE clock: <strong>{instance.reClock ?? '—'}</strong></span>
        <span>PE step: <strong>{instance.peStep ?? '—'}</strong></span>
        <span>Machines: <strong>{instance.machineCount}</strong></span>
        <span>
          Input cells set:{' '}
          <strong>
            {instance.inputCellsSet}
            {instance.perceptionDimension != null ? ` / ${instance.perceptionDimension}` : ''}
          </strong>
        </span>
        <span>Active events: <strong>{instance.activeEventCount}</strong></span>
        <span>Just matched: <strong>{instance.justMatchedCount}</strong></span>
        <span>Sources: <strong>{instance.sourcesCount}</strong></span>
      </div>

      {categoryEntries.length > 0 && (
        <div className="universe-category-chips" aria-label={`Machine categories for ${instance.id}`}>
          {categoryEntries.map(([cat, count]) => (
            <span key={cat} className="universe-chip">{cat}: {count}</span>
          ))}
        </div>
      )}

      {(instance.reError || instance.peError) && (
        <div className="universe-error">
          {instance.reError && <div>RE: {instance.reError}</div>}
          {instance.peError && <div>PE: {instance.peError}</div>}
        </div>
      )}

      <div className="universe-card-tree">
        <DomainTreeToggleButton
          ref={toggleBtnRef}
          isVisible={isTreeVisible}
          controlsId={controlsId}
          onToggle={toggleTree}
        />
        {isTreeVisible && (
          <div
            ref={treeRegionRef}
            id={controlsId}
            role="tree"
            aria-label={`Domain tree for ${instance.id}`}
            data-testid={`universe-domain-tree-${instance.id}`}
          >
            {!instance.running ? (
              <div style={{ color: '#64748b', marginTop: 6 }}>Instance is not running.</div>
            ) : !machinesDetail ? (
              <div style={{ color: '#64748b', marginTop: 6 }}>Loading domain tree…</div>
            ) : domainGroups.length === 0 ? (
              <div style={{ color: '#64748b', marginTop: 6 }}>No machines loaded.</div>
            ) : (
              <ul className="universe-card-tree-list">
                {domainGroups.map((group) => {
                  const open = expandedDomains[group.domain] ?? true;
                  return (
                    <li key={group.domain} role="treeitem" aria-expanded={open} style={{ marginBottom: 4 }}>
                      <button
                        type="button"
                        onClick={() => setExpandedDomains((prev) => ({ ...prev, [group.domain]: !open }))}
                        style={{
                          background: 'transparent', border: 'none', color: '#cbd5e1',
                          cursor: 'pointer', padding: 0, fontSize: 11, fontWeight: 600,
                        }}
                      >
                        {open ? '▾' : '▸'} {group.domain} ({group.machines.length})
                      </button>
                      {open && (
                        <ul role="group" style={{ listStyle: 'none', paddingLeft: 14, margin: '2px 0 0' }}>
                          {group.machines.map((m) => (
                            <li key={m.id} role="treeitem" style={{ color: '#94a3b8', fontFamily: 'monospace', fontSize: 10 }}>
                              {m.name} · in {formatRegion(m.input)} · out {formatRegion(m.output)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </article>
  );
};

export const UniverseView: React.FC = () => {
  const [section, setSection] = useState<UniverseSectionTab>('all');
  const [overview, setOverview] = useState<UniverseOverviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [comparedIds, setComparedIds] = useState<string[]>([]);
  const [machinesByEngine, setMachinesByEngine] = useState<Record<string, UniverseMachinesResponse>>({});
  const [perceptionByEngine, setPerceptionByEngine] = useState<Record<string, UniversePerceptionResponse>>({});
  const initializedSelectionRef = useRef(false);
  // Loads in flight, by kind and engine. The effect below re-runs on every
  // response that lands, and an engine whose detail had not arrived yet was
  // requested again each time: one refresh of two compared engines fanned out
  // into many concurrent 24 MB corpus reads, and the backend's small reads
  // queued behind them past their 10 s timeout. One load per engine and kind
  // at a time.
  const inFlightRef = useRef(new Set<string>());

  const loadInstanceDetail = useCallback(async (id: string) => {
    const key = `detail:${id}`;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    try {
      const [mRes, pRes] = await Promise.allSettled([
        universeApi.machines(id),
        universeApi.perception(id),
      ]);
      if (mRes.status === 'fulfilled') {
        setMachinesByEngine((prev) => ({ ...prev, [id]: mRes.value }));
      }
      if (pRes.status === 'fulfilled') {
        setPerceptionByEngine((prev) => ({ ...prev, [id]: pRes.value }));
      }
    } finally {
      inFlightRef.current.delete(key);
    }
  }, []);

  const loadMachinesOnly = useCallback(async (id: string) => {
    const key = `machines:${id}`;
    // A detail load already fetches this engine's machines.
    if (inFlightRef.current.has(key) || inFlightRef.current.has(`detail:${id}`)) return;
    inFlightRef.current.add(key);
    try {
      const m = await universeApi.machines(id);
      setMachinesByEngine((prev) => ({ ...prev, [id]: m }));
    } catch {
      // handled per-card via overview errors
    } finally {
      inFlightRef.current.delete(key);
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await universeApi.overview();
      setOverview(data);
      setError(null);
      const runningIds = data.instances.filter((i) => i.running).map((i) => i.id);
      let nextCompared: string[];
      if (!initializedSelectionRef.current) {
        initializedSelectionRef.current = true;
        nextCompared = runningIds.slice(0, 2);
        setComparedIds(nextCompared);
      } else {
        setComparedIds((prev) => prev.filter((id) => runningIds.includes(id)));
        nextCompared = runningIds;
      }
      await Promise.all(nextCompared.map((id) => loadInstanceDetail(id)));
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, [loadInstanceDetail]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    for (const id of comparedIds) {
      if (!machinesByEngine[id] || !perceptionByEngine[id]) {
        void loadInstanceDetail(id);
      }
    }
  }, [comparedIds, machinesByEngine, perceptionByEngine, loadInstanceDetail]);

  const toggleCompare = useCallback((id: string) => {
    setComparedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const corpusRows = useMemo(() => {
    const map: Record<string, UniverseMachinesResponse['machines']> = {};
    for (const id of comparedIds) {
      map[id] = machinesByEngine[id]?.machines ?? [];
    }
    return buildCorpusComparison(comparedIds, map);
  }, [comparedIds, machinesByEngine]);

  const comparedPerceptions = useMemo(
    () => comparedIds.map((id) => perceptionByEngine[id]).filter((p): p is UniversePerceptionResponse => Boolean(p)),
    [comparedIds, perceptionByEngine],
  );

  const inputDiff = useMemo(
    () => findInputSpaceDiffCells(comparedPerceptions),
    [comparedPerceptions],
  );

  const show = (key: Exclude<UniverseSectionTab, 'all'>) => section === 'all' || section === key;

  return (
    <div className="universe-view" data-testid="universe-view">
      <header className="universe-header">
        <ViewNav />
        <span className="universe-title">Universe</span>
        <span className="universe-readonly-badge" data-testid="universe-readonly-badge">read-only</span>
        {overview && (
          <span style={{ fontSize: 11, color: '#94a3b8' }}>
            {overview.runningCount}/{overview.instanceCount} running · comparing {comparedIds.length}
          </span>
        )}
        <div className="universe-tabs" role="tablist" aria-label="Universe sections">
          {(
            [
              ['all', 'All'],
              ['corpus', 'Corpus'],
              ['input-space', 'Input Space'],
              ['reality-events', 'Reality Events'],
              ['localai', 'localAI'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={section === id}
              className={`universe-tab-btn${section === id ? ' is-active' : ''}`}
              data-testid={`universe-tab-${id}`}
              onClick={() => setSection(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="universe-refresh-btn"
          data-testid="universe-refresh"
          onClick={() => void refresh()}
          disabled={loading}
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      <main className="universe-body">
        {error && <div className="universe-error" role="alert">Universe fetch failed: {error}</div>}

        {/* Engines */}
        <section className="universe-section" data-testid="universe-engines-section">
          <div className="universe-section-header">
            <h2 className="universe-section-title">Engines ({overview?.instanceCount ?? 0})</h2>
            <span style={{ fontSize: 11, color: '#64748b' }}>
              Tick running instances to compare corpus, input space, and reality events side by side.
            </span>
          </div>
          {!overview ? (
            <div style={{ fontSize: 12, color: '#64748b' }}>Loading instance registry…</div>
          ) : overview.instances.length === 0 ? (
            <div style={{ fontSize: 12, color: '#64748b' }}>No instances registered.</div>
          ) : (
            <div className="universe-engine-grid">
              {overview.instances.map((inst) => (
                <UniverseEngineCard
                  key={inst.id}
                  instance={inst}
                  compared={comparedIds.includes(inst.id)}
                  onToggleCompare={toggleCompare}
                  machinesDetail={machinesByEngine[inst.id]}
                  onRequestMachines={loadMachinesOnly}
                />
              ))}
            </div>
          )}
        </section>

        {/* Corpus comparison */}
        {show('corpus') && (
          <section className="universe-section" data-testid="universe-corpus-section">
            <div className="universe-section-header">
              <h2 className="universe-section-title">Corpus Comparison ({corpusRows.length} machines)</h2>
              <span style={{ fontSize: 11, color: '#64748b' }}>
                Matched by machine name; differences are marked neutrally.
              </span>
            </div>
            {comparedIds.length === 0 ? (
              <div style={{ fontSize: 12, color: '#64748b' }}>Select one or more running engines above to inspect loaded corpora.</div>
            ) : corpusRows.length === 0 ? (
              <div style={{ fontSize: 12, color: '#64748b' }}>No loaded machines reported for the selected engines.</div>
            ) : (
              <table className="universe-table" data-testid="universe-corpus-table">
                <thead>
                  <tr>
                    <th>Machine</th>
                    {comparedIds.map((id) => (
                      <th key={id}>{id}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {corpusRows.map((row) => (
                    <tr
                      key={row.name}
                      data-testid={`corpus-row-${row.name}`}
                      data-diff={row.missingOnAny ? 'missing' : row.regionDiffers ? 'region' : 'same'}
                    >
                      <td>
                        <strong>{row.name}</strong>
                        {row.missingOnAny && <span className="universe-diff-tag">absent on an engine</span>}
                        {row.regionDiffers && <span className="universe-diff-tag">region differs</span>}
                      </td>
                      {comparedIds.map((id) => {
                        const cell = row.byEngine[id];
                        if (!cell?.present || !cell.entry) {
                          return <td key={id} style={{ color: '#64748b' }}>not loaded</td>;
                        }
                        const m = cell.entry;
                        return (
                          <td key={id} style={{ fontFamily: 'monospace' }}>
                            <div>in {formatRegion(m.input)} · out {formatRegion(m.output)}</div>
                            <div style={{ color: '#94a3b8' }}>
                              active {m.activeEvents.length} · matched {m.justMatchedEvents.length}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}

        {/* Input space comparison */}
        {show('input-space') && (
          <section className="universe-section" data-testid="universe-input-space-section">
            <div className="universe-section-header">
              <h2 className="universe-section-title">Input Space</h2>
              {comparedPerceptions.length >= 2 && (
                <span style={{ fontSize: 11, color: inputDiff.diffCells.length ? '#facc15' : '#4ade80' }} data-testid="input-space-diff-summary">
                  {inputDiff.diffCells.length
                    ? `${inputDiff.diffCells.length} differing cell(s): ${inputDiff.diffCells.slice(0, 16).join(', ')}${inputDiff.diffCells.length > 16 ? '…' : ''}`
                    : 'All compared input-space cells match'}
                </span>
              )}
            </div>
            {comparedPerceptions.length === 0 ? (
              <div style={{ fontSize: 12, color: '#64748b' }}>Select one or more running engines to inspect assembled input spaces.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {comparedPerceptions.map((pe) => {
                  const stripLen = Math.min(pe.perceptionDimension || pe.assembledVector.length, STRIP_DISPLAY_LIMIT);
                  return (
                    <div key={pe.instanceId} data-testid={`input-space-engine-${pe.instanceId}`} style={{ border: '1px solid #1e293b', borderRadius: 4, padding: 8 }}>
                      <div style={{ fontSize: 11, marginBottom: 4 }}>
                        <strong>{pe.instanceId}</strong> ({pe.runtime}) · step {pe.step ?? '—'} · {pe.nonZeroCells}/{pe.perceptionDimension} non-zero
                      </div>
                      <div className="universe-strip" aria-label={`Input space strip for ${pe.instanceId}`}>
                        {Array.from({ length: stripLen }, (_, idx) => {
                          const val = pe.assembledVector[idx] ?? 0;
                          const diff = inputDiff.diffSet.has(idx);
                          const alpha = Math.min(1, Math.max(0, Math.abs(val)));
                          return (
                            <span
                              key={idx}
                              className={`universe-strip-cell${diff ? ' is-diff' : ''}`}
                              data-cell={idx}
                              data-diff={diff ? 'true' : 'false'}
                              title={`cell ${idx}: ${val}${diff ? ' (differs across compared engines)' : ''}`}
                              style={alpha > 1e-6 ? { background: `rgba(56, 189, 248, ${0.25 + alpha * 0.75})` } : undefined}
                            />
                          );
                        })}
                      </div>
                      <div style={{ fontSize: 10, color: '#94a3b8', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {pe.sources.length === 0 ? (
                          <span>No sources registered.</span>
                        ) : (
                          pe.sources.map((s) => (
                            <span key={s.id} className="universe-chip">
                              {s.name} ({s.kind}) [{s.offset}..{s.offset + s.length}) {s.active ? 'active' : 'inactive'}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Reality events & ISRE history */}
        {show('reality-events') && (
          <section className="universe-section" data-testid="universe-reality-events-section">
            <div className="universe-section-header">
              <h2 className="universe-section-title">Reality Events &amp; ISRE History</h2>
            </div>
            {comparedIds.length === 0 ? (
              <div style={{ fontSize: 12, color: '#64748b' }}>Select one or more running engines to inspect active events and ISRE history.</div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 12 }}>
                {comparedIds.map((id) => {
                  const detail = machinesByEngine[id];
                  const withEvents = (detail?.machines ?? []).filter(
                    (m) => m.activeEvents.length > 0 || m.justMatchedEvents.length > 0,
                  );
                  return (
                    <div key={id} data-testid={`reality-events-engine-${id}`} style={{ border: '1px solid #1e293b', borderRadius: 4, padding: 8 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                        {id} · clock {detail?.reClock ?? '—'}
                      </div>
                      {withEvents.length === 0 ? (
                        <div style={{ fontSize: 11, color: '#64748b', marginBottom: 8 }}>No active or just-matched events.</div>
                      ) : (
                        <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 8px', fontSize: 11 }}>
                          {withEvents.map((m) => (
                            <li key={m.id} style={{ marginBottom: 4 }}>
                              <strong>{m.name}</strong>:{' '}
                              <span style={{ color: '#4ade80' }}>
                                matched [{m.justMatchedEvents.map((e) => e.eventId).join(', ') || '—'}]
                              </span>{' '}
                              ·{' '}
                              <span style={{ color: '#38bdf8' }}>
                                active [{m.activeEvents.map((e) => e.eventId).join(', ') || '—'}]
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>
                        Latest ISRE history ({detail?.isreHistory.length ?? 0})
                      </div>
                      {!detail?.isreHistory.length ? (
                        <div style={{ fontSize: 10, color: '#64748b' }}>No ISRE history entries reported.</div>
                      ) : (
                        <table className="universe-table">
                          <thead>
                            <tr><th>Step</th><th>Dim</th><th>Non-zero</th><th>Cells</th></tr>
                          </thead>
                          <tbody>
                            {detail.isreHistory.slice(-5).map((h, idx) => (
                              <tr key={`${h.stepNumber}-${idx}`}>
                                <td>{h.stepNumber}</td>
                                <td>{h.length}</td>
                                <td>{h.nonZeroCells}</td>
                                <td style={{ fontFamily: 'monospace' }}>
                                  {h.nonZero.length === 0
                                    ? '—'
                                    : `${h.nonZero.slice(0, 6).map((c) => `[${c.index}]=${c.value}`).join(', ')}${h.nonZero.length > 6 ? '…' : ''}`}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* localAI panel (#298, relocated from Perception view) */}
        {show('localai') && (
          <section className="universe-section" data-testid="universe-localai-section">
            <div className="universe-section-header">
              <h2 className="universe-section-title">localAI</h2>
              <span style={{ fontSize: 11, color: '#64748b' }}>
                Universe-wide RAG collections, agent graph, and OpenClaw agents (#298).
              </span>
            </div>
            <LocalAIPanel />
          </section>
        )}
      </main>
    </div>
  );
};

export default UniverseView;
