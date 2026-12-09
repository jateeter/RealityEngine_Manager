/**
 * Settings › Engine instances (#390) after Rust and Go became voters
 * (RealityEngine_CI#839): they register without a role, so the stop list is
 * keyed on the runtime the launch hook starts, never on `role: follower`.
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EngineInstancesSection } from '../EngineInstancesSection';
import { api } from '../../api';
import type { EngineInstance } from '../../types';

const inst = (id: string, runtime: string, extra: Partial<EngineInstance> = {}): EngineInstance => ({
  id, runtime, re_url: `https://h:1/${id}`, pe_url: `https://h:2/${id}`, re_port: 1, pe_port: 2,
  pid_re: null, pid_pe: null, started_at: '', status: 'running', ...extra,
});

beforeEach(() => {
  vi.spyOn(api, 'getEngines').mockResolvedValue({
    instances: [inst('cpp-1', 'cpp'), inst('lsp-1', 'lsp'), inst('scala-1', 'scala'), inst('rust-1', 'rust'), inst('go-1', 'go')],
    activeId: 'cpp-1',
  } as never);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('EngineInstancesSection', () => {
  it('offers Stop for the rust and go voters, and not for the universe-started voters', async () => {
    render(<EngineInstancesSection open />);
    expect(await screen.findByTestId('engine-stop-rust-1')).toBeTruthy();
    expect(screen.getByTestId('engine-stop-go-1')).toBeTruthy();
    expect(screen.queryByTestId('engine-stop-cpp-1')).toBeNull();
    expect(screen.getByTestId('settings-engine-instances').textContent).toContain('5-of-5');
  });
});
