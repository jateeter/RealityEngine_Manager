import { describe, expect, it } from 'vitest';
import { setSelect, setStarter, starterStatus, validSelect, validStarter } from '../klines/frameStarter.js';
import type { Http, Instance } from '../klines/panel.js';

// A stub PE serving the frame starter the way the voters do (#972).
class Pe {
  role = 'off'; oracle: string | null = null; hasKey = true; served = true; select: any[] = [];
  http(): Http {
    const ok = (data: any) => ({ status: 200, data });
    return {
      get: async () => this.served
        ? ok({ role: this.role, oracle: this.oracle, select: this.select, started: 3, resumed: 1, closed: 2, concurrences: 0, divergences: 0, undelivered: 0, pending: 0, errors: 0, last: [] })
        : { status: 404, data: { error: 'Not found' } },
      patch: async (_url, body: any) => {
        if (body.frameSelect) { this.select = body.frameSelect; return ok({ success: true, frameSelect: this.select }); }
        if (body.frameStarter === 'self' && !this.hasKey) return { status: 409, data: { error: 'frameStarter self requires its key' } };
        this.role = body.frameStarter; this.oracle = body.frameStarter === 'delegate' ? body.frameOracle : null;
        return ok({ success: true, frameStarter: this.role });
      },
      put: async () => ok({}), delete: async () => ok({}), postText: async () => ({ status: 200, text: '' }),
    };
  }
}
const inst = (id: string, runtime = 'cpp'): Instance => ({ id, runtime, re_url: 'https://re.test', pe_url: 'https://pe.test' });

describe('frame starter (Settings › Agentic workflow)', () => {
  it('reads the role and counts back from the PE', async () => {
    const s = await starterStatus(new Pe().http(), inst('cpp-1'));
    expect(s).toMatchObject({ supported: true, starter: 'off', role: 'voter', counts: { started: 3, closed: 2 } });
  });
  it('shows a PE without the starter as unsupported, never off', async () => {
    const pe = new Pe(); pe.served = false;
    expect(await starterStatus(pe.http(), inst('rust-1', 'rust'))).toMatchObject({ supported: false, role: 'follower' });
  });
  it('switches and reads back', async () => {
    const pe = new Pe();
    const r = await setStarter(pe.http(), inst('lsp-1', 'lsp'), 'delegate', 'cpp-1');
    expect(r.refused).toBeUndefined();
    expect(r.status).toMatchObject({ starter: 'delegate', oracle: 'cpp-1' });
  });
  it("passes the PE's refusal through", async () => {
    const pe = new Pe(); pe.hasKey = false;
    const r = await setStarter(pe.http(), inst('cpp-1'), 'self', null);
    expect(r.refused).toEqual({ status: 409, error: 'frameStarter self requires its key' });
    expect(r.status.starter).toBe('off');
  });
  it('refuses a malformed request before calling the PE', () => {
    const all = [inst('cpp-1'), inst('lsp-1', 'lsp')];
    expect(validStarter('on', null, all, 'cpp-1')).toMatch(/must be one of/);
    expect(validStarter('delegate', null, all, 'lsp-1')).toBe('a delegate needs frameOracle');
    expect(validStarter('delegate', 'lsp-1', all, 'lsp-1')).toBe('a delegate cannot be its own oracle');
    expect(validStarter('delegate', 'go-1', all, 'lsp-1')).toMatch(/not in the instance registry/);
    expect(validStarter('self', 'cpp-1', all, 'lsp-1')).toBe('frameOracle is only for a delegate');
    expect(validStarter('delegate', 'cpp-1', all, 'lsp-1')).toBeNull();
  });

  it('sets a frame selection and reads it back; a malformed one is refused first', async () => {
    const pe = new Pe();
    const r = await setSelect(pe.http(), inst('cpp-1'), [{ machine: 'M' }, { machine: 'N', sequence: 's' }]);
    expect(r.refused).toBeUndefined();
    expect(r.status.select).toEqual([{ machine: 'M' }, { machine: 'N', sequence: 's' }]);
    expect(validSelect([{ sequence: 'x' }])).toMatch(/frameSelect requires/);
    expect(validSelect('M')).toMatch(/frameSelect requires/);
    expect(validSelect([])).toBeNull();
  });
});
