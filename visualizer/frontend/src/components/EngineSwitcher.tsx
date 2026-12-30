import { instanceWindowUrl } from '../windowBinding';
import { boundFetch } from '../windowBinding';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { EngineInstance } from '../types';
import { clockTitle, formatInstanceClocks, type InstanceClocks } from '../utils/instanceClock';
import { useVisualizerStore } from '../store';

// Every runtime the instance registry can list (#390): the five voters
// (RealityEngine_CI#839).
export const RUNTIME_COLOURS: Record<string, string> = {
  scala: '#dc4f2b',
  cpp:   '#5b8dd9',
  lsp:   '#7ab648',
  rust:  '#b7410e',
  go:    '#00add8',
};

/** A follower never votes (QUORUM_CONTRACT.md section 1); its row says so. */
export function isFollower(inst: Pick<EngineInstance, 'role'>): boolean {
  return inst.role === 'follower';
}

/** Only a running instance can be made active. */
export function isSelectable(inst: Pick<EngineInstance, 'status'>): boolean {
  return (inst.status ?? 'running') === 'running';
}

function roleBadge(inst: EngineInstance) {
  const follower = isFollower(inst);
  return (
    <span data-testid={`engine-role-${inst.id}`} title={follower
      ? 'Conformance follower: held against the voters, never a vote'
      : 'Voter: one of the five that form the 5-of-5 quorum'}
      style={{
        fontSize: '0.6rem', padding: '0 4px', borderRadius: 3, marginLeft: 2,
        border: `1px solid ${follower ? '#c9a227' : 'rgba(255,255,255,0.25)'}`,
        color: follower ? '#c9a227' : '#aab',
      }}>
      {follower ? 'follower' : 'voter'}
    </span>
  );
}

function runtimeBadge(runtime: string) {
  const bg = RUNTIME_COLOURS[runtime] ?? '#888';
  return (
    <span style={{
      background: bg, color: '#fff',
      fontSize: '0.65rem', fontWeight: 700,
      padding: '1px 5px', borderRadius: 3,
      textTransform: 'uppercase', letterSpacing: '0.04em',
      marginLeft: 4,
    }}>
      {runtime}
    </span>
  );
}

// proxyPath is a same-origin path on the visualizer backend (e.g.
// /api/engine/default/health).  All engine health checks route through
// the backend proxy so the browser never makes cross-origin requests to
// arbitrary engine host:port addresses, avoiding CORS blocks.
function StatusDot({ proxyPath }: { proxyPath: string }) {
  const [healthy, setHealthy] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const res = await boundFetch(proxyPath, { signal: AbortSignal.timeout(3000) });
        if (!cancelled) setHealthy(res.ok);
      } catch {
        if (!cancelled) setHealthy(false);
      }
    };
    void check();
    const t = setInterval(check, 10_000);
    return () => { cancelled = true; clearInterval(t); };
  }, [proxyPath]);

  const colour = healthy === null ? '#888' : healthy ? '#4caf50' : '#f44336';
  return (
    <span style={{
      display: 'inline-block', width: 8, height: 8,
      borderRadius: '50%', background: colour,
      marginRight: 6, flexShrink: 0,
    }} title={healthy === null ? 'checking…' : healthy ? 'healthy' : 'unreachable'} />
  );
}

// The instance's two Lamport clocks, RE and PE (RealityEngine_CI#600), through
// the backend (/api/engine/:id/clock), refreshed while the menu is open.
function ClockLine({ id }: { id: string }) {
  const [clocks, setClocks] = useState<InstanceClocks | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const res = await boundFetch(`/api/engine/${encodeURIComponent(id)}/clock`, { signal: AbortSignal.timeout(4000) });
        if (!cancelled) setClocks(res.ok ? await res.json() as InstanceClocks : null);
      } catch {
        if (!cancelled) setClocks(null);
      }
    };
    void read();
    const t = setInterval(read, 5_000);
    return () => { cancelled = true; clearInterval(t); };
  }, [id]);

  return (
    <div data-testid={`engine-clock-${id}`} title={clockTitle(clocks)}
      style={{ fontSize: '0.68rem', color: '#9aa', paddingLeft: 14, fontFamily: 'monospace' }}>
      {formatInstanceClocks(clocks)}
    </div>
  );
}

interface Props {
  onSwitch?: (instance: EngineInstance) => void;
}

export function EngineSwitcher({ onSwitch }: Props) {
  const [instances, setInstances] = useState<EngineInstance[]>([]);
  const activeId = useVisualizerStore(s => s.activeEngineId);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const setActiveEngineId = useVisualizerStore(s => s.setActiveEngineId);

  const refresh = async () => {
    try {
      const reg = await api.getEngines();
      setInstances(reg.instances);
      if (useVisualizerStore.getState().activeEngineId === null && reg.instances.length) {
        setActiveEngineId(reg.instances[0].id);
      }
    } catch { /* backend offline */ }
  };

  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 10_000);
    // An instance added or stopped from Visualizer Settings shows at once (#390).
    const onChanged = () => { void refresh(); };
    window.addEventListener('re:engines-changed', onChanged);
    return () => { clearInterval(t); window.removeEventListener('re:engines-changed', onChanged); };
  }, []);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  if (instances.length === 0 && activeId === null) return null;

  const active = instances.find(i => i.id === activeId);

  const handleSelect = async (inst: EngineInstance) => {
    if (switching) return;

    // Choosing the instance already active is still a choice, and the menu has
    // to acknowledge it. This used to share the `switching` early-return, so a
    // click on the active row did nothing at all: no switch, correctly, but
    // also no dismissal — the panel stayed open with no feedback, and the user
    // had to click away to close a menu they had just used.
    //
    // It is the common case, not an edge one: the active instance is listed,
    // and on a single-instance universe it is the only thing to click.
    if (inst.id === activeId) { setOpen(false); return; }
    // Listed, never chosen: an instance that is not running (#390).
    if (!isSelectable(inst)) return;

    setSwitching(true);
    setOpen(false);
    try {
      // Before the event: views refetch on it and read the new engine's selection.
      setActiveEngineId(inst.id);
      onSwitch?.(inst);
    } catch (e) {
      console.error('Engine switch failed', e);
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div ref={dropdownRef} style={{ position: 'relative', display: 'inline-block' }}>
      <button
        onClick={() => setOpen(o => !o)}
        disabled={switching}
        title="Switch active engine instance"
        style={{
          display: 'flex', alignItems: 'center', gap: 4,
          background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.18)',
          color: '#fff', borderRadius: 6, padding: '4px 10px',
          cursor: switching ? 'wait' : 'pointer', fontSize: '0.8rem',
          opacity: switching ? 0.7 : 1,
        }}
      >
        <StatusDot proxyPath={`/api/engine/${encodeURIComponent(activeId ?? 'unbound')}/health`} />
        {activeId ?? 'unbound'}
        {active ? runtimeBadge(active.runtime) : <span>unavailable</span>}
        <span style={{ marginLeft: 4, opacity: 0.7, fontSize: '0.7rem' }}>▾</span>
      </button>

      {open && (
        // Anchored so a test can scope to the open dropdown. Without it the
        // only way to assert "instance X is listed" is a page-wide text match,
        // which also hits the collapsed button — that already renders the
        // active instance's id — and Playwright's strict mode rejects the two
        // matches. The CI workflow excludes the affected spec by name today.
        <div data-testid="engine-switcher-dropdown" style={{
          position: 'absolute', top: '110%', right: 0, zIndex: 1000,
          background: '#1e2127', border: '1px solid rgba(255,255,255,0.15)',
          borderRadius: 8, minWidth: 280, boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
          overflow: 'hidden',
        }}>
          <div style={{
            padding: '6px 12px', fontSize: '0.7rem', color: '#888',
            borderBottom: '1px solid rgba(255,255,255,0.08)', textTransform: 'uppercase',
            letterSpacing: '0.06em',
          }}>
            Engine Instances
          </div>
          {instances.map(inst => {
            const isActive = inst.id === activeId;
            const selectable = isSelectable(inst);
            return (
              <div key={inst.id}>
              <button
                data-testid={`engine-row-${inst.id}`}
                onClick={() => { void handleSelect(inst); }}
                disabled={!selectable && !isActive}
                title={selectable ? undefined : `${inst.id} is ${inst.status}; only a running instance can be made active`}
                style={{
                  display: 'flex', alignItems: 'flex-start', width: '100%',
                  background: isActive ? 'rgba(255,255,255,0.07)' : 'transparent',
                  border: 'none', color: '#fff', padding: '8px 12px',
                  opacity: selectable ? 1 : 0.55,
                  cursor: isActive ? 'default' : selectable ? 'pointer' : 'not-allowed', textAlign: 'left',
                  flexDirection: 'column', gap: 2,
                  borderBottom: '1px solid rgba(255,255,255,0.05)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <StatusDot proxyPath={`/api/engine/${inst.id}/health`} />
                  <span style={{ fontWeight: isActive ? 700 : 400, fontSize: '0.85rem' }}>
                    {inst.id}
                  </span>
                  {runtimeBadge(inst.runtime)}
                  {roleBadge(inst)}
                  <span data-testid={`engine-status-${inst.id}`}
                    style={{ fontSize: '0.62rem', color: selectable ? '#8a8' : '#f0a04b' }}>
                    {inst.status ?? 'running'}
                  </span>
                  {isActive && (
                    <span style={{ fontSize: '0.65rem', color: '#4caf50', marginLeft: 'auto' }}>
                      active
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '0.7rem', color: '#888', paddingLeft: 14 }}>
                  RE {inst.re_url} · PE {inst.pe_url}
                </div>
                <ClockLine id={inst.id} />
              </button>
              <a href={instanceWindowUrl(inst.id)} target="_blank" rel="noopener noreferrer"
                data-testid={`engine-new-window-${inst.id}`} style={{ display: 'block', padding: '2px 12px 8px', color: '#9bc' }}>Open in new window</a>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
