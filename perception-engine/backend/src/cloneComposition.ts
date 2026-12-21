/** Clone-only composition. Rules are authored data, never parsed from prose. */
export type Json = Record<string, any>;
export class CloneError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export interface Clone { cloneId: string; generation: number; envelopeId: string; input: {offset: number; length: number}; output: {offset: number; length: number}; fanout: {offset: number; length: number}; block: {offset: number; length: number}; }
export function cloneList(body: Json): Clone[] {
  if (!Array.isArray(body.clones)) throw new CloneError(502, 'invalid clone allocation response');
  const seen = new Set<string>();
  for (const c of body.clones) {
    if (!c || typeof c.cloneId !== 'string' || !c.cloneId || !whole(c.generation) || seen.has(c.cloneId)) throw new CloneError(502, 'invalid clone allocation');
    seen.add(c.cloneId);
    if (!whole(c.block?.offset) || c.block.offset < 20480 || c.block.offset >= 86016 || (c.block.offset-20480)%64 || c.block.length !== 64) throw new CloneError(502, 'invalid clone block');
    for (const [role, delta] of [['input',0],['output',16],['fanout',32]] as const) {
      const r = c[role];
      if (!r || r.offset !== c.block.offset+delta || !whole(r.length) || r.length>16) throw new CloneError(502, 'invalid clone region');
    }
  }
  return body.clones;
}
export function cloneIdentity(c: Clone): string { return `${c.cloneId}/${c.generation}`; }
export function cloneGenerations(clones: Clone[]): Json { return Object.fromEntries(clones.map(c => [c.cloneId,c.generation])); }
export function cloneCompletion(body: Json, clones: Clone[]): Json | undefined {
  if (!Object.prototype.hasOwnProperty.call(body,'cloneId') && !Object.prototype.hasOwnProperty.call(body,'generation')) return undefined;
  if (typeof body.cloneId !== 'string' || !body.cloneId || !whole(body.generation)) throw new CloneError(400,'cloneId and generation are required');
  const c = clones.find(c => c.cloneId === body.cloneId);
  if (!c) throw new CloneError(404,'no live clone');
  if (c.generation !== body.generation) throw new CloneError(409,'stale clone generation');
  if (Object.prototype.hasOwnProperty.call(body,'envelopeId') && body.envelopeId !== c.envelopeId) throw new CloneError(409,'clone envelope mismatch');
  if (Object.prototype.hasOwnProperty.call(body,'region') && (body.region?.offset !== c.input.offset || body.region?.length !== c.input.length)) throw new CloneError(409,'clone input region mismatch');
  if (!Array.isArray(body.values) || body.values.length !== c.input.length || body.values.some((x: unknown) => typeof x !== 'number' || !Number.isFinite(x))) throw new CloneError(400,'clone completion width or values invalid');
  return { ...body, sensorId: `clone-completion:${cloneIdentity(c)}`, region: {...c.input}, triggerPush: false };
}
export function normalizationRules(c: Clone, machine: Json): Json[] {
  const rules: Json[] = [];
  for (const e of machine.metadata?.interconnections ?? []) {
    if (e.type !== 'published-domain-bus-producer') continue;
    if (!Array.isArray(e.targetInputElements) || !Array.isArray(e.fanoutNormalization) || e.targetInputElements.length !== e.fanoutNormalization.length) throw new CloneError(422,'missing or invalid fanoutNormalization');
    for (const r of e.fanoutNormalization) {
      if (!r || !whole(r.outputElement) || r.outputElement >= c.output.length || !['copy','eq','ne','lt','lte','gt','gte'].includes(r.op) || (r.op !== 'copy' && (typeof r.value !== 'number' || !Number.isFinite(r.value)))) throw new CloneError(422,'invalid fanout normalization rule');
      rules.push(r);
    }
  }
  if (rules.length !== c.fanout.length) throw new CloneError(422,'fanout normalization width mismatch');
  return rules;
}
export function composeCloneFanout(vector: number[], clones: Clone[], machines: Map<string, Json>): number[] {
  const out = [...vector];
  const writes: Array<[number,number]> = [];
  for (const c of clones) {
    const m = machines.get(c.cloneId);
    if (!m) throw new CloneError(502,'clone definition unavailable');
    normalizationRules(c,m).forEach((r,i) => {
      const x = vector[c.output.offset+r.outputElement] ?? 0;
      if (!Number.isFinite(x)) throw new CloneError(422,'non-finite clone output');
      const v = r.op === 'copy' ? x : Number(r.op === 'eq' ? x === r.value : r.op === 'ne' ? x !== r.value : r.op === 'lt' ? x < r.value : r.op === 'lte' ? x <= r.value : r.op === 'gt' ? x > r.value : x >= r.value);
      writes.push([c.fanout.offset+i,v]);
    });
  }
  for (const [i,v] of writes) { while (out.length <= i) out.push(0); out[i]=v; }
  return out;
}
/** Drop old-generation values even when an RE recycled and reused a block. */
export function clearChangedCloneBlocks(vector: number[], previous: Clone[], current: Clone[]): void {
  const identities = new Set(current.map(cloneIdentity));
  const prior = new Set(previous.map(cloneIdentity));
  for (const c of [...previous.filter(c => !identities.has(cloneIdentity(c))), ...current.filter(c => !prior.has(cloneIdentity(c)))]) vector.fill(0,c.block.offset,Math.min(vector.length,c.block.offset+64));
}
