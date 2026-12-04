/**
 * LocalAIPanel (RealityEngine_Manager#298): what localAIStack answers from and
 * who acts on its behalf, for the universe the instance registry describes.
 *
 *   Documents — each RAG collection's sources (default corpus or added by hand),
 *               add (file or pasted text), remove, and Inspect a retrieval.
 *   Agents    — localAI's agent graph (tools, model, run a turn) and the
 *               OpenClaw gateway's agents with the machine each follows.
 *
 * localAI serves every engine in the instance registry, so none of this is
 * per engine. Reads need no confirmation; removing a source does. Every call
 * goes through the Visualizer backend (/api/localai-panel).
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  COLLECTIONS, localaiApi, removeWarning,
  type AgentTurn, type Collection, type DocumentsResponse, type InspectChunk, type OpenClawAgents, type Overview,
} from './localaiApi';

const T = {
  surface: '#0f172a', border: '#1e293b', text: '#e2e8f0', dim: '#64748b', dim2: '#94a3b8',
  ok: '#22c55e', err: '#f87171', accent: '#38bdf8', warn: '#f59e0b',
};
const box: React.CSSProperties = { border: `1px solid ${T.border}`, borderRadius: 6, padding: 10, marginBottom: 10, background: T.surface };
const h: React.CSSProperties = { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: T.dim2, margin: '0 0 8px' };
const btn: React.CSSProperties = { background: '#1e293b', color: T.text, border: `1px solid #334155`, borderRadius: 4, padding: '3px 10px', fontSize: 12, cursor: 'pointer' };
const input: React.CSSProperties = { background: '#020617', color: T.text, border: `1px solid #334155`, borderRadius: 4, padding: '4px 6px', fontSize: 12 };
const td: React.CSSProperties = { padding: '3px 6px', borderBottom: `1px solid ${T.border}`, fontSize: 12, color: T.text, verticalAlign: 'top' };

function Err({ text }: { text: string | null }) {
  return text ? <div role="alert" style={{ color: T.err, fontSize: 12, margin: '4px 0' }}>{text}</div> : null;
}

export function LocalAIPanel() {
  const [tab, setTab] = useState<'documents' | 'agents'>('documents');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    localaiApi.overview().then(o => { setOverview(o); setError(null); }).catch(e => setError(String(e.message ?? e)));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  return (
    <div data-testid="localai-panel" style={{ padding: 12, color: T.text, fontSize: 12 }}>
      <div style={{ color: T.dim, marginBottom: 8 }}>
        localAI {overview?.localai ? <code>{overview.localai}</code> : ''} serves every engine in the instance registry:
        its documents and agents belong to this universe, not to one engine.
      </div>
      <Err text={error} />
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        {(['documents', 'agents'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            style={{ ...btn, borderColor: tab === t ? T.accent : '#334155', color: tab === t ? T.accent : T.text }}>
            {t === 'documents' ? 'Documents' : 'Agents'}
          </button>
        ))}
        <button style={btn} onClick={refresh}>Refresh</button>
      </div>
      {tab === 'documents' ? <Documents overview={overview} onChange={refresh} /> : <Agents overview={overview} />}
    </div>
  );
}

// ── Documents ───────────────────────────────────────────────────────────────

function Status({ overview }: { overview: Overview | null }) {
  const s = overview?.status;
  if (!overview) return null;
  if (!s) return <Err text={overview.statusError} />;
  const last = s.seed.last;
  return (
    <div style={box}>
      <div style={h}>Status</div>
      <div>Embedder <code>{s.embedder.model}</code> ({s.embedder.dim})</div>
      <table style={{ borderCollapse: 'collapse', marginTop: 6 }}>
        <tbody>
          {s.collections.map(c => (
            <tr key={`${c.logical}-${c.physical}`}>
              <td style={td}>{c.logical}</td>
              <td style={{ ...td, color: c.state === 'ok' ? T.ok : c.state === 'mismatch' ? T.err : T.warn }}>{c.state}</td>
              <td style={td}>{c.points ?? '—'} points</td>
              <td style={{ ...td, color: T.dim }}>{c.model ?? ''} {c.dim ?? ''}{c.why ? ` — ${c.why}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Err text={s.error} />
      <div style={{ marginTop: 6, color: T.dim2 }}>
        Default corpus <code>{s.seed.directory}</code>: seeding {s.seed.enabled ? 'on' : 'off'} at start.
        {last ? (last.error ? <span style={{ color: T.err }}> Last seed failed: {last.error}</span>
          : <> Last seed {last.at}: {last.results.map(r => `${r.collection} ${r.expected} expected, ${r.added} added, ${r.kept} kept, ${r.removed} removed`).join('; ')}.</>)
          : ' No seed has run in this localAI process.'}
      </div>
    </div>
  );
}

function Documents({ overview, onChange }: { overview: Overview | null; onChange: () => void }) {
  const [collection, setCollection] = useState<Collection>('localai_docs');
  const [docs, setDocs] = useState<DocumentsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [source, setSource] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const seedEnabled = overview?.status?.seed.enabled ?? true;

  const load = useCallback(() => {
    localaiApi.documents(collection).then(d => { setDocs(d); setError(null); }).catch(e => setError(String(e.message ?? e)));
  }, [collection]);
  useEffect(() => { load(); }, [load]);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true); setError(null); setNote(null);
    try { setNote(await fn()); load(); onChange(); } catch (e: any) { setError(String(e.message ?? e)); } finally { setBusy(false); }
  };

  return (
    <>
      <Status overview={overview} />
      <div style={box}>
        <div style={h}>Documents</div>
        <label>Collection{' '}
          <select aria-label="collection" style={input} value={collection} onChange={e => setCollection(e.target.value as Collection)}>
            {COLLECTIONS.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        {docs && <span style={{ color: T.dim, marginLeft: 8 }}>{docs.points} chunks in {docs.sources.length} sources</span>}
        <Err text={error} />
        {note && <div style={{ color: T.ok, margin: '4px 0' }}>{note}</div>}
        <table data-testid="localai-sources" style={{ borderCollapse: 'collapse', width: '100%', marginTop: 6 }}>
          <thead><tr>{['Source', 'Chunks', 'Origin', 'Added', ''].map(x => <th key={x} style={{ ...td, color: T.dim, textAlign: 'left' }}>{x}</th>)}</tr></thead>
          <tbody>
            {docs?.sources.map(r => (
              <tr key={r.source}>
                <td style={td}><code>{r.source}</code></td>
                <td style={td}>{r.chunks}</td>
                <td style={{ ...td, color: r.seed === false ? T.text : T.dim2 }}>
                  {r.seed === true ? 'default corpus' : r.seed === 'mixed' ? 'default corpus + by hand' : 'added by hand'}
                </td>
                <td style={{ ...td, color: T.dim }}>{r.ingestedAt ?? '—'}</td>
                <td style={td}>
                  <button style={btn} disabled={busy} aria-label={`remove ${r.source}`}
                    onClick={() => window.confirm(removeWarning(r, seedEnabled)) && act(async () => {
                      const res = await localaiApi.remove(collection, r.source);
                      return `Removed ${res.deleted} chunk${res.deleted === 1 ? '' : 's'} of ${res.source}` +
                        (res.returnsOnRestart ? '; it returns at the next localAI start.' : '.');
                    })}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={box}>
        <div style={h}>Add to {collection}</div>
        <div style={{ marginBottom: 6 }}>
          <input type="file" aria-label="upload file" accept=".md,.txt,.pdf,.markdown" disabled={busy}
            onChange={e => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void act(async () => `${f.name}: ${(await localaiApi.addFile(collection, f)).ingested_chunks} chunks added.`);
            }} />
        </div>
        <input aria-label="source name" placeholder="source name, e.g. notes.md" style={{ ...input, width: '100%', marginBottom: 4 }}
          value={source} onChange={e => setSource(e.target.value)} />
        <textarea aria-label="document text" placeholder="paste text" rows={4} style={{ ...input, width: '100%' }}
          value={text} onChange={e => setText(e.target.value)} />
        <button style={{ ...btn, marginTop: 4 }} disabled={busy || !text.trim() || !source.trim()}
          onClick={() => act(async () => {
            const r = await localaiApi.addText(collection, source, text);
            setText(''); setSource('');
            return `${r.ingested_chunks} chunks added.`;
          })}>Add text</button>
      </div>

      <Inspect collection={collection} />
    </>
  );
}

function Inspect({ collection }: { collection: Collection }) {
  const [question, setQuestion] = useState('');
  const [k, setK] = useState(5);
  const [chunks, setChunks] = useState<InspectChunk[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setError(null);
    localaiApi.inspect(collection, question, k).then(r => setChunks(r.chunks)).catch(e => setError(String(e.message ?? e)));
  };
  return (
    <div style={box}>
      <div style={h}>Inspect retrieval</div>
      <div style={{ color: T.dim, marginBottom: 4 }}>
        The top chunks a query ranks in {collection}, with scores. A read: it writes nothing to the engines.
      </div>
      <input aria-label="inspect question" placeholder="a question" style={{ ...input, width: '70%' }}
        value={question} onChange={e => setQuestion(e.target.value)} onKeyDown={e => e.key === 'Enter' && question.trim() && run()} />
      <input aria-label="top k" type="number" min={1} max={50} style={{ ...input, width: 50, marginLeft: 4 }}
        value={k} onChange={e => setK(Number(e.target.value) || 5)} />
      <button style={{ ...btn, marginLeft: 4 }} disabled={!question.trim()} onClick={run}>Inspect</button>
      <Err text={error} />
      {chunks && (chunks.length === 0 ? <div style={{ color: T.warn, marginTop: 6 }}>Nothing found.</div> : (
        <ol data-testid="localai-inspect" style={{ paddingLeft: 18, marginTop: 6 }}>
          {chunks.map((c, i) => (
            <li key={i} style={{ marginBottom: 6 }}>
              <span style={{ color: T.accent }}>{c.score.toFixed(3)}</span> <code>{c.source}</code>
              {c.seed && <span style={{ color: T.dim }}> (default corpus)</span>}
              <div style={{ color: T.dim2, whiteSpace: 'pre-wrap', maxHeight: 90, overflow: 'auto' }}>{c.text}</div>
            </li>
          ))}
        </ol>
      ))}
    </div>
  );
}

// ── Agents ──────────────────────────────────────────────────────────────────

function Agents({ overview }: { overview: Overview | null }) {
  const [message, setMessage] = useState('');
  const [turn, setTurn] = useState<AgentTurn | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [oc, setOc] = useState<OpenClawAgents | null>(null);
  const [ocError, setOcError] = useState<string | null>(null);

  useEffect(() => {
    localaiApi.openclawAgents().then(setOc).catch(e => setOcError(String(e.message ?? e)));
  }, []);

  const run = async () => {
    setRunning(true); setError(null); setTurn(null);
    try { setTurn(await localaiApi.agentTurn(message)); } catch (e: any) { setError(String(e.message ?? e)); } finally { setRunning(false); }
  };

  return (
    <>
      <div style={box}>
        <div style={h}>localAI agent graph</div>
        {overview?.agent ? (
          <>
            <div>Model <code>{overview.agent.model}</code></div>
            <ul style={{ paddingLeft: 18, margin: '6px 0' }}>
              {overview.agent.tools.map(t => (
                <li key={t.name}><code>{t.name}</code> <span style={{ color: T.dim }}>{t.description.split('\n')[0]}</span></li>
              ))}
            </ul>
          </>
        ) : <Err text={overview?.agentError ?? null} />}
        <div style={{ color: T.dim, marginBottom: 4 }}>A turn lights localai/agent* on every engine, as any turn does.</div>
        <textarea aria-label="agent message" rows={2} placeholder="ask the agent" style={{ ...input, width: '100%' }}
          value={message} onChange={e => setMessage(e.target.value)} />
        <button style={{ ...btn, marginTop: 4 }} disabled={running || !message.trim()} onClick={run}>
          {running ? 'Running…' : 'Run a turn'}
        </button>
        <Err text={error} />
        {turn && (
          <div data-testid="localai-agent-turn" style={{ marginTop: 8 }}>
            <div style={{ color: T.dim2 }}>{turn.tool_calls_made} tool call{turn.tool_calls_made === 1 ? '' : 's'}</div>
            {(turn.tool_calls ?? []).map((c, i) => (
              <details key={i} style={{ margin: '4px 0' }}>
                <summary><code>{c.name}</code>({JSON.stringify(c.args)})</summary>
                <div style={{ color: T.dim2, whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'auto' }}>{c.result}</div>
              </details>
            ))}
            <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{turn.answer}</div>
          </div>
        )}
      </div>

      <div style={box}>
        <div style={h}>OpenClaw agents</div>
        <Err text={ocError} />
        {oc && (
          <>
            <div style={{ color: T.dim, marginBottom: 4 }}>
              From <code>{oc.config}</code>.{' '}
              {oc.gateway.asked && !oc.gateway.error
                ? `The gateway serves ${oc.gateway.served} model ids.`
                : `Loaded state unknown: ${oc.gateway.error}.`}
              {' '}An agent id longer than 64 characters is cut with a hash suffix (localOpenClawStack#76), so it is not always the slug.
            </div>
            <table data-testid="openclaw-agents" style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead><tr>{['Agent', 'Machine', 'Model', 'Loaded'].map(x => <th key={x} style={{ ...td, color: T.dim, textAlign: 'left' }}>{x}</th>)}</tr></thead>
              <tbody>
                {oc.agents.map(a => (
                  <tr key={a.id}>
                    <td style={td}>
                      <code>{a.id}</code>{a.idShortened && <span style={{ color: T.warn }} title="shortened id"> ✂</span>}
                      {a.clone && <span style={{ color: T.dim }}> (clone)</span>}
                      {a.name && <div style={{ color: T.dim }}>{a.name}</div>}
                    </td>
                    <td style={td}>{a.machine ? <><code>{a.machine.id}</code><div style={{ color: T.dim }}>{a.machine.domain}</div></> : '—'}</td>
                    <td style={{ ...td, color: T.dim2 }}>{a.model ?? '—'}</td>
                    <td style={{ ...td, color: a.loaded ? T.ok : a.loaded === false ? T.err : T.dim }}>
                      {a.loaded === null ? '?' : a.loaded ? 'yes' : 'no'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </>
  );
}
