// Visualizer Settings › Agentic workflow (RealityEngine_CI#972, option A C2):
// each PE's frame starter, read and switched through the PE's own control API.
// Manager holds no copy of the role; every write is read back.
//
//   PATCH {pe}/api/config   {frameStarter: off|self|oracle|delegate, frameOracle?}
//   GET   {pe}/api/frames/started
//
// The PE refuses what it cannot do (no key, no oracle, a sandbox replica), and
// that refusal is shown as given. A PE that does not serve the starter is
// `unsupported` (a follower without C4 yet), never `off`.

import type { Http, Instance } from './panel.js';
import { roleOf } from './panel.js';

export const STARTER_ROLES = ['off', 'self', 'oracle', 'delegate'] as const;
export interface FrameSelection { machine: string; sequence?: string }
export type StarterRole = typeof STARTER_ROLES[number];

export interface StarterStatus {
  id: string;
  runtime: string;
  role: 'voter' | 'follower';
  supported: boolean;
  starter?: StarterRole;
  oracle?: string | null;
  /** Which K-lines are framed: none unless selected (owner, 2026-12-04). */
  select?: FrameSelection[];
  counts?: { started: number; resumed: number; closed: number; concurrences: number; divergences: number;
             undelivered: number; pending: number; errors: number };
  error?: string;
}

const trim = (u: string) => u.replace(/\/+$/, '');
const COUNTS = ['started', 'resumed', 'closed', 'concurrences', 'divergences', 'undelivered', 'pending', 'errors'] as const;

export async function starterStatus(http: Http, inst: Instance): Promise<StarterStatus> {
  const base = { id: inst.id, runtime: inst.runtime, role: roleOf(inst) };
  if (!inst.pe_url) return { ...base, supported: false, error: 'no PE' };
  try {
    const r = await http.get(`${trim(inst.pe_url)}/api/frames/started`);
    if (r.status !== 200 || !(STARTER_ROLES as readonly string[]).includes(r.data?.role)) return { ...base, supported: false };
    const counts = Object.fromEntries(COUNTS.map(k => [k, Number(r.data[k] ?? 0)])) as StarterStatus['counts'];
    return { ...base, supported: true, starter: r.data.role, oracle: r.data.oracle ?? null,
             select: Array.isArray(r.data.select) ? r.data.select : [], counts };
  } catch (e: any) {
    return { ...base, supported: false, error: String(e?.message ?? e) };
  }
}

/** A refusal Manager makes before calling the PE: the request's own shape. */
export function validStarter(starter: unknown, oracle: unknown, instances: Instance[], self: string): string | null {
  if (!(STARTER_ROLES as readonly unknown[]).includes(starter)) return `frameStarter must be one of ${STARTER_ROLES.join(', ')}`;
  if (starter !== 'delegate') return oracle == null ? null : 'frameOracle is only for a delegate';
  if (typeof oracle !== 'string' || !oracle) return 'a delegate needs frameOracle';
  if (oracle === self) return 'a delegate cannot be its own oracle';
  if (!instances.some(i => i.id === oracle)) return `frameOracle ${oracle} is not in the instance registry`;
  return null;
}

/** Switches one PE's starter and reads it back: the status, and the PE's refusal if any. */
export async function setStarter(http: Http, inst: Instance, starter: StarterRole, oracle: string | null):
    Promise<{ status: StarterStatus; refused?: { status: number; error: string } }> {
  if (!inst.pe_url) return { status: await starterStatus(http, inst), refused: { status: 409, error: 'no PE' } };
  const body: Record<string, unknown> = { frameStarter: starter };
  if (starter === 'delegate') body.frameOracle = oracle;
  const r = await http.patch(`${trim(inst.pe_url)}/api/config`, body);
  const status = await starterStatus(http, inst);
  if (r.status !== 200) return { status, refused: { status: r.status, error: String(r.data?.error ?? `PE answered ${r.status}`) } };
  if (status.starter !== starter) return { status, refused: { status: 502, error: `PE reads frameStarter ${status.starter ?? 'nothing'}` } };
  return { status };
}

/** A refusal Manager makes before calling the PE: a frameSelect's own shape. */
export function validSelect(select: unknown): string | null {
  const ok = Array.isArray(select) && select.every((e: any) => e && typeof e === 'object' && typeof e.machine === 'string'
    && e.machine.length > 0 && (e.sequence === undefined || e.sequence === null || typeof e.sequence === 'string'));
  return ok ? null : 'frameSelect requires an array of {machine, sequence?}';
}

/** Sets one PE's frame selection and reads it back. */
export async function setSelect(http: Http, inst: Instance, select: FrameSelection[]):
    Promise<{ status: StarterStatus; refused?: { status: number; error: string } }> {
  if (!inst.pe_url) return { status: await starterStatus(http, inst), refused: { status: 409, error: 'no PE' } };
  const r = await http.patch(`${trim(inst.pe_url)}/api/config`, { frameSelect: select });
  const status = await starterStatus(http, inst);
  if (r.status !== 200) return { status, refused: { status: r.status, error: String(r.data?.error ?? `PE answered ${r.status}`) } };
  const want = JSON.stringify(select.map((e) => (e.sequence ? { machine: e.machine, sequence: e.sequence } : { machine: e.machine })));
  if (JSON.stringify(status.select ?? []) !== want) return { status, refused: { status: 502, error: 'PE reads a different frameSelect' } };
  return { status };
}
