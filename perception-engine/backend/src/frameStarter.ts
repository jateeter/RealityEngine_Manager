// The frame starter (RealityEngine_CI SURFACE_SPEC "Frame starter";
// CONTINUATIONS_APPROVAL_CHAIN "Frames started by a Perception Engine"; #972,
// C2/C4), following the voters.
//
// The PE instigates and the lifecycle governs. After each push, off the push
// path and in step order, the starter opens a frame per opened K-line
// (POST {lifecycle}/klines/frames, keyed by re-frame-key/1), records a governed
// firing (resuming k0 at the frame's first), and closes the frame at the
// K-line's close. `self` holds its instance's sole-use key, `oracle` the
// shared key; a `delegate` holds none and sends the same facts to its oracle's
// PE, which records a concurrence or a divergence. A sandbox replica
// (PE_SANDBOX=1) accepts only `off`.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const STARTER_ROLES = ['off', 'self', 'oracle', 'delegate'] as const;
const COUNTS = ['started', 'resumed', 'closed', 'concurrences', 'divergences', 'undelivered', 'errors'] as const;

/** The calls the starter makes; axios in production, a fake in tests. */
export interface StarterHttp {
  get(url: string): Promise<any>;
  post(url: string, body: unknown, key?: string): Promise<{ status: number; data: any }>;
}

export class StarterRefusal extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function secretsDir(): string {
  const d = process.env['RE_SECRETS_DIR'];
  return join(d && d.length ? d : join(homedir(), '.reality-engine', 'secrets'), 'RealityEngine_CI');
}

export function readKey(name: string): string {
  try { return readFileSync(join(secretsDir(), name), 'utf8').split('\n')[0]!.trim(); } catch { return ''; }
}

/** LIFECYCLE_URL, else the address startUniverse.sh --assets writes beside the
 *  keys (lifecycle-starter.url), read at use: the stack starts after the PEs. */
function lifecycleUrl(): string {
  const v = process.env['LIFECYCLE_URL'];
  return (v && v.length ? v : readKey('lifecycle-starter.url')).replace(/\/+$/, '');
}

export function frameKey(fingerprint: string, machine: string, sequence: string, step: number, reason: string): string {
  return createHash('sha256')
    .update(`re-frame-key/1\n${fingerprint}\n${machine}\n${sequence}\n${step}\n${reason}\n`, 'utf8').digest('hex');
}

export class FrameStarter {
  role: string = 'off';
  oracle = '';
  private reInstance = '';
  private queue: Promise<void> = Promise.resolve();
  private klineFrames = new Map<string, string>();
  private keyFrames = new Map<string, string>();
  private machineIds = new Map<string, string>();
  private pending: any[] = [];
  // Which K-lines are framed (owner, 2026-12-04): none by default. A K-line is
  // framed when, at its open, its machine (and sequence, when named) is
  // selected; it keeps its frame to its close.
  select: Array<{ machine: string; sequence?: string }> = [];
  private delegated = new Set<string>();
  // frame id -> the key that opened it: a frame is followed to its close with
  // it, whatever the role or the selection does after (owner, 2026-12-04).
  private frameKeys = new Map<string, string>();
  private queued = 0;
  private last: any[] = [];
  private counts: Record<string, number> = Object.fromEntries(COUNTS.map(k => [k, 0]));

  constructor(private reUrl: string, private http: StarterHttp) {}

  private async instance(): Promise<string> {
    if (!this.reInstance) {
      try { this.reInstance = String((await this.http.get(`${this.reUrl}/api/engine/clock`))?.instance ?? ''); } catch { /* unknown */ }
    }
    return this.reInstance;
  }

  /** Validates and applies a frameStarter / frameOracle change; throws a
   *  StarterRefusal and changes nothing when refused. */
  async set(starter: unknown, oracle: unknown): Promise<void> {
    if (starter !== undefined && starter !== null && typeof starter !== 'string') {
      throw new StarterRefusal(400, 'frameStarter requires a string');
    }
    const role = typeof starter === 'string' ? starter : this.role;
    const oracleId = typeof oracle === 'string' ? oracle : role === 'delegate' ? this.oracle : '';
    if (!(STARTER_ROLES as readonly string[]).includes(role)) {
      throw new StarterRefusal(400, 'frameStarter must be off, self, oracle or delegate');
    }
    const sandbox = process.env['PE_SANDBOX'];
    if ((sandbox === '1' || sandbox === 'true') && role !== 'off') throw new StarterRefusal(409, 'a sandbox replica starts no frames');
    if (role === 'delegate' && !oracleId) throw new StarterRefusal(409, 'a delegate needs frameOracle');
    if (role === 'oracle' && !readKey('lifecycle-starter-shared.token')) throw new StarterRefusal(409, 'frameStarter oracle requires its key');
    if (role === 'self') {
      const id = await this.instance();
      if (!id || !readKey(`lifecycle-starter-${id}.token`)) throw new StarterRefusal(409, 'frameStarter self requires its key');
    }
    this.role = role;
    this.oracle = role === 'delegate' ? oracleId : '';
  }

  /** Applies a frameSelect value, an array of {machine, sequence?}; throws a
   *  StarterRefusal (400) and changes nothing when it is malformed. */
  setSelect(v: unknown): void {
    const ok = Array.isArray(v) && v.every((e: any) => e && typeof e === 'object' && typeof e.machine === 'string' && e.machine
      && (e.sequence === undefined || e.sequence === null || typeof e.sequence === 'string'));
    if (!ok) throw new StarterRefusal(400, 'frameSelect requires an array of {machine, sequence?}');
    this.select = (v as any[]).map((e) => (typeof e.sequence === 'string' ? { machine: e.machine, sequence: e.sequence } : { machine: e.machine }));
  }

  private selected(machine: string, sequence: string): boolean {
    return this.select.some((e) => e.machine === machine && (e.sequence === undefined || e.sequence === sequence));
  }

  /** The step's K-line facts, queued in step order, off the push path (#972),
   *  with the role, the oracle and which opened K-lines are selected taken now:
   *  a K-line's frame is decided at its open, however late the queue reaches
   *  it. Off with nothing open, nothing is queued; open frames are followed to
   *  their close after a switch-off. */
  enqueue(step: any): void {
    // Queued steps may still open frames, so a step is skipped only when
    // nothing is open and nothing is queued.
    if (this.role === 'off' && this.klineFrames.size === 0 && this.delegated.size === 0 && this.queued === 0) return;
    const selected = this.role === 'off' ? [] : (step?.klines?.opened ?? [])
      .filter((o: any) => this.selected(String(o.focal?.machine ?? ''), String(o.focal?.sequence ?? '')))
      .map((o: any) => o.id);
    const facts = { stepNumber: step?.stepNumber, corpus: step?.corpus, klines: step?.klines, mergeBatch: step?.mergeBatch,
      role: this.role, oracle: this.oracle, selected };
    this.queued += 1;
    this.queue = this.queue.then(() => this.runStep(facts)).catch((e) => {
      this.counts['errors']!++;
      console.error(`frame starter: ${e?.message ?? e}`);
    }).finally(() => { this.queued -= 1; });
  }

  /** A lifecycle refusal of a firing, resume or close: counted and logged. */
  private refused(what: string, fid: string, answer: unknown): void {
    console.error(`frame starter: ${what} ${fid} refused: ${JSON.stringify(answer ?? null).slice(0, 300)}`);
    this.counts['errors']!++;
  }

  /** Resolves once every queued step has run (tests). */
  drained(): Promise<void> { return this.queue; }

  private async machineId(name: string): Promise<string> {
    const known = this.machineIds.get(name);
    if (known) return known;
    let id = '';
    try { id = String((await this.http.get(`${this.reUrl}/api/machines/${encodeURIComponent(name)}/prepared`))?.id ?? ''); } catch { /* none */ }
    if (id) this.machineIds.set(name, id);
    return id;
  }

  private async lifecycle(path: string, body: unknown, key: string): Promise<any> {
    try { return (await this.http.post(`${lifecycleUrl()}${path}`, body, key)).data ?? {}; } catch { return {}; }
  }

  private async runStep(step: any): Promise<void> {
    const role: string = step.role ?? 'off', oracleId: string = step.oracle ?? '';
    const chosen = new Set<string>(step.selected ?? []);
    const klines = step.klines;
    if (!klines || typeof klines !== 'object') return;
    const instance = await this.instance();
    const fingerprint = String(step.corpus?.fingerprint ?? '');
    const key = role === 'oracle' ? readKey('lifecycle-starter-shared.token')
      : role === 'self' ? readKey(`lifecycle-starter-${instance}.token`) : '';
    const n = Number(step.stepNumber ?? 0);
    // New frames: only K-lines selected at their open, and only while on.
    for (const o of role === 'off' ? [] : klines.opened ?? []) {
      if (!chosen.has(o.id)) continue;
      const machine = String(o.focal?.machine ?? ''), sequence = String(o.focal?.sequence ?? '');
      const fk = frameKey(fingerprint, machine, sequence, Number(o.open?.step ?? 0), String(o.open?.reason ?? 'departure'));
      if (role === 'delegate') { this.delegated.add(o.id); await this.delegate('opened', fk, o.id, n, oracleId, machine, sequence); continue; }
      const kline = { id: o.id, instance, focal: { machine, machineId: await this.machineId(machine), sequence },
        open: o.open, chain: o.chain, continues: o.continues, fedBy: o.fedBy };
      const f = await this.lifecycle('/klines/frames', { key: fk, kline, corpus: step.corpus }, key);
      if (typeof f.frameId !== 'string') { this.counts['errors']!++; continue; }
      this.klineFrames.set(o.id, f.frameId);
      this.frameKeys.set(f.frameId, key);
      if (role === 'oracle') this.keyFrames.set(fk, f.frameId);
      this.counts['started']!++;
      this.last.push({ kline: o.id, key: fk, frameId: f.frameId, step: n });
      if (this.last.length > 64) this.last.shift();
    }
    if (role === 'oracle') await this.settlePending();
    // A governed firing of a K-line this PE follows: recorded, and k0 resumed at
    // the frame's first, with the key that opened it.
    for (const op of step.mergeBatch ?? []) {
      if (!op?.governance || typeof op.governance !== 'object') continue;
      for (const kid of op.klines ?? []) {
        if (this.delegated.has(kid)) { if (role === 'delegate') await this.delegate('firing', '', kid, n, oracleId); continue; }
        const fid = this.klineFrames.get(kid);
        if (!fid) continue;
        const fkey = this.frameKeys.get(fid) ?? '';
        const fired = await this.lifecycle(`/klines/frames/${fid}/firings`, { step: n, op }, fkey);
        if (typeof fired.revision !== 'string') { this.refused('firing', fid, fired); continue; }
        // k0 is resumed once, at the frame's first firing; later firings are recorded only.
        if (fired.frame?.firings !== 1) continue;
        const resumed = await this.lifecycle(`/frames/${fid}/continuations/k0/resume`, { generation: 1 }, fkey);
        if (typeof resumed.outcome === 'string') this.counts['resumed']!++; else this.refused('resume', fid, resumed);
      }
    }
    // A close of a K-line this PE follows, whatever the role is now.
    for (const c of klines.closed ?? []) {
      if (this.delegated.delete(c.id)) continue;
      const fid = this.klineFrames.get(c.id);
      if (!fid) continue;
      this.klineFrames.delete(c.id);
      const fkey = this.frameKeys.get(fid) ?? '';
      this.frameKeys.delete(fid);
      const closed = await this.lifecycle(`/klines/frames/${fid}/close`, { outcome: c.outcome, reason: c.reason,
        step: c.close?.step, difference: c.difference, subsumedBy: c.subsumedBy }, fkey);
      if (typeof closed.outcome === 'string') this.counts['closed']!++; else this.refused('close', fid, closed);
    }
  }

  /** A delegate's request to its oracle's PE, resolved through the instance
   *  registry. Undeliverable: counted, and nothing is started. */
  private async delegate(event: string, fk: string, kline: string, step: number, oracleId: string,
                         machine?: string, sequence?: string): Promise<void> {
    try {
      const registry = await this.http.get(process.env['RE_REGISTRY_URL'] ?? '');
      const peUrl = String((registry?.instances ?? []).find((i: any) => i.id === oracleId)?.pe_url ?? '').replace(/\/+$/, '');
      if (peUrl) {
        const r = await this.http.post(`${peUrl}/api/frames/requests`,
          { key: fk, kline, instance: await this.instance(), step, event, machine: machine ?? null, sequence: machine ? sequence : null });
        if (r.status < 300) return;
      }
    } catch { /* undelivered */ }
    this.counts['undelivered']!++;
  }

  private async recordConcurrence(fid: string, request: any): Promise<any> {
    const r = await this.lifecycle(`/frames/${fid}/concurrences`,
      { instance: request.instance, kline: request.kline, key: request.key }, readKey('lifecycle-starter-shared.token'));
    const verdict = typeof r.verdict === 'string' ? r.verdict : 'pending';
    if (verdict === 'concurrence') this.counts['concurrences']!++;
    if (verdict === 'divergence') this.counts['divergences']!++;
    return { success: true, frame: fid, verdict };
  }

  /** Pending delegate requests whose key the oracle has now opened. */
  private async settlePending(): Promise<void> {
    const ready = this.pending.filter(p => this.keyFrames.has(p.key));
    this.pending = this.pending.filter(p => !this.keyFrames.has(p.key));
    for (const p of ready) await this.recordConcurrence(this.keyFrames.get(p.key)!, p);
  }

  /** POST /api/frames/requests, served by an oracle. */
  async request(body: any): Promise<{ status: number; body: any }> {
    const pending = { success: true, frame: null, verdict: 'pending' };
    if (this.role !== 'oracle') return { status: 409, body: { error: 'this PE is not an oracle' } };
    if (body?.event !== 'opened') return { status: 200, body: pending };
    // A K-line outside this oracle's own selection is untracked here, answered
    // at once and never held as pending.
    if (typeof body.machine === 'string' && !this.selected(body.machine, String(body.sequence ?? ''))) {
      return { status: 200, body: { success: true, frame: null, verdict: 'untracked' } };
    }
    const fid = this.keyFrames.get(body.key);
    if (!fid) { this.pending.push(body); return { status: 200, body: pending }; }
    return { status: 200, body: await this.recordConcurrence(fid, body) };
  }

  /** GET /api/frames/started. */
  started(): any {
    return { role: this.role, oracle: this.oracle || null, select: [...this.select], ...this.counts, pending: this.pending.length,
      queued: this.queued, open: this.klineFrames.size, last: [...this.last] };
  }
}
