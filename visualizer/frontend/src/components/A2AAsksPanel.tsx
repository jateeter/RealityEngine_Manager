import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { PEA2AAsk, PEA2AStatus } from '../types';

const STATUS_BADGE: Record<string, { bg: string; fg: string; border: string }> = {
  pending:  { bg: '#422006', fg: '#fbbf24', border: '#92400e' },
  approved: { bg: '#052e16', fg: '#4ade80', border: '#166534' },
  denied:   { bg: '#450a0a', fg: '#f87171', border: '#991b1b' },
};

export const A2AAsksPanel: React.FC = () => {
  const [status, setStatus] = useState<PEA2AStatus | null>(null);
  const [asks, setAsks] = useState<PEA2AAsk[]>([]);
  const [filter, setFilter] = useState<'all' | 'pending' | 'approved' | 'denied'>('all');
  const [approver, setApprover] = useState('operator-reviewer');
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [stRes, asksRes] = await Promise.all([
        api.getPEA2AStatus(),
        api.getPEA2AAsks(filter === 'all' ? undefined : filter),
      ]);
      setStatus(stRes);
      setAsks(asksRes.asks ?? []);
      setError(null);
    } catch (e: any) {
      setError(e?.response?.data?.error ?? e?.message ?? 'Failed to load A2A asks');
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleResolve = async (askId: string, decision: 'approve' | 'deny') => {
    const trimmedApprover = approver.trim();
    if (!trimmedApprover) {
      setError('Approver identity is required.');
      return;
    }
    setBusyId(askId);
    setError(null);
    try {
      await api.resolvePEA2AAsk(askId, decision, trimmedApprover, reason.trim() || undefined);
      await load();
    } catch (e: any) {
      const msg = e?.response?.data?.error ?? e?.message ?? `Failed to ${decision} ask`;
      setError(msg);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#e2e8f0', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            A2A Governance &amp; Asks
          </div>
          {status && (
            <div style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace', marginTop: 2 }}>
              {status.reA2aVersion} · A2A {status.a2aVersion} · ACS {status.acsVersion} · {status.participation}
              {status.agbom ? ` · ${status.agbom.tlsProfile}` : ''}
              {status.telemetry ? ` · dispatches: ${status.telemetry.dispatchesTotal} · mcp: ${status.telemetry.mcpCallsTotal}` : ''}
            </div>
          )}
        </div>
        <button
          onClick={() => void load()}
          style={{
            padding: '4px 10px', borderRadius: 4, border: '1px solid #334155',
            background: '#0f172a', color: '#cbd5e1', fontSize: 11, cursor: 'pointer',
          }}
        >
          ↻ Refresh
        </button>
      </div>

      {error && (
        <div role="alert" style={{ padding: '8px 12px', borderRadius: 4, background: '#450a0a', border: '1px solid #991b1b', color: '#fca5a5', fontSize: 12 }}>
          ⚠ {error}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 10px', background: '#0f172a', border: '1px solid #1e293b', borderRadius: 6 }}>
        <label style={{ fontSize: 11, color: '#94a3b8', display: 'flex', alignItems: 'center', gap: 6 }}>
          Approver:
          <input
            aria-label="Approver"
            value={approver}
            onChange={(e) => setApprover(e.target.value)}
            style={{ background: '#020617', border: '1px solid #334155', borderRadius: 4, padding: '3px 8px', color: '#e2e8f0', fontSize: 11, width: 150 }}
          />
        </label>
        <label style={{ fontSize: 11, color: '#94a3b8', display: 'flex', alignItems: 'center', gap: 6 }}>
          Reason:
          <input
            aria-label="Resolution Reason"
            placeholder="optional"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{ background: '#020617', border: '1px solid #334155', borderRadius: 4, padding: '3px 8px', color: '#e2e8f0', fontSize: 11, width: 160 }}
          />
        </label>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          {(['all', 'pending', 'approved', 'denied'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              style={{
                padding: '3px 8px', borderRadius: 4, fontSize: 10, fontWeight: 700, textTransform: 'uppercase', cursor: 'pointer',
                border: filter === f ? '1px solid #38bdf8' : '1px solid #334155',
                background: filter === f ? '#0c4a6e' : '#020617',
                color: filter === f ? '#7dd3fc' : '#94a3b8',
              }}
            >
              {f}
            </button>
          ))}
        </div>
      </div>

      {asks.length === 0 ? (
        <div style={{ padding: 20, textAlign: 'center', color: '#64748b', fontSize: 12, border: '1px dashed #1e293b', borderRadius: 6 }}>
          No A2A asks {filter === 'all' ? '' : `with status "${filter}"`}.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {asks.map((ask) => {
            const badge = STATUS_BADGE[ask.status] ?? { bg: '#1e293b', fg: '#cbd5e1', border: '#334155' };
            const isPending = ask.status === 'pending';
            const disabled = !isPending || busyId === ask.askId;
            return (
              <div
                key={ask.askId}
                style={{
                  padding: '10px 12px', borderRadius: 6, background: '#0b1220',
                  border: '1px solid #1e293b', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontFamily: 'monospace', fontSize: 12, fontWeight: 700, color: '#e2e8f0' }}>{ask.askId}</span>
                    <span style={{
                      fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 4,
                      background: badge.bg, color: badge.fg, border: `1px solid ${badge.border}`,
                      textTransform: 'uppercase',
                    }}>
                      {ask.status}
                    </span>
                    <span style={{ fontFamily: 'monospace', fontSize: 11, color: '#7dd3fc' }}>{ask.hook}</span>
                  </div>
                  <div style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace' }}>
                    dispatch={ask.dispatchId} · preparer={ask.preparer} · session={ask.sessionId}
                    {ask.approver ? ` · approver=${ask.approver}` : ''}
                  </div>
                  {ask.reason && <div style={{ fontSize: 11, color: '#cbd5e1' }}>Reason: {ask.reason}</div>}
                </div>
                {isPending && (
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button
                      disabled={disabled}
                      onClick={() => void handleResolve(ask.askId, 'approve')}
                      style={{
                        padding: '4px 10px', borderRadius: 4, border: '1px solid #166534',
                        background: '#14532d', color: '#86efac', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                      }}
                    >
                      Approve
                    </button>
                    <button
                      disabled={disabled}
                      onClick={() => void handleResolve(ask.askId, 'deny')}
                      style={{
                        padding: '4px 10px', borderRadius: 4, border: '1px solid #991b1b',
                        background: '#7f1d1d', color: '#fca5a5', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                      }}
                    >
                      Deny
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default A2AAsksPanel;
