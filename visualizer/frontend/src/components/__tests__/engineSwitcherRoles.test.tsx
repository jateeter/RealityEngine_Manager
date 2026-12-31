/**
 * The engine dropdown lists every instance the instance registry holds (#390):
 * voters and followers, each with its runtime, role and status, and an instance
 * that is not running is listed but cannot be made active.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EngineSwitcher, RUNTIME_COLOURS } from '../EngineSwitcher';
import { api } from '../../api';
import { useVisualizerStore } from '../../store';
import type { EngineInstance } from '../../types';

const inst = (id: string, runtime: string, extra: Partial<EngineInstance> = {}): EngineInstance => ({
  id, runtime, re_url: `https://h:1/${id}`, pe_url: `https://h:2/${id}`, re_port: 1, pe_port: 2,
  pid_re: null, pid_pe: null, started_at: '', status: 'running', ...extra,
});

const INSTANCES = [
  inst('cpp-1', 'cpp'), inst('lsp-1', 'lsp'), inst('scala-1', 'scala'),
  inst('rust-1', 'rust'),
  inst('go-1', 'go', { status: 'stopped' }),
  inst('next-1', 'next', { role: 'follower' }),
];

beforeEach(() => {
  window.history.replaceState({}, '', '/?instance=cpp-1');
  useVisualizerStore.setState({ activeEngineId: 'cpp-1' });
  vi.spyOn(api, 'getEngines').mockResolvedValue({ instances: INSTANCES, activeId: 'cpp-1' } as never);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('EngineSwitcher', () => {
  it('lists voters and followers with runtime, role and status', async () => {
    render(<EngineSwitcher />);
    fireEvent.click(await screen.findByTitle('Switch active engine instance'));
    const menu = screen.getByTestId('engine-switcher-dropdown');
    for (const { id } of INSTANCES) expect(menu.querySelector(`[data-testid="engine-row-${id}"]`)).toBeTruthy();
    expect(screen.getByTestId('engine-role-rust-1').textContent).toBe('voter');
    expect(screen.getByTestId('engine-role-next-1').textContent).toBe('follower');
    expect(screen.getByTestId('engine-role-cpp-1').textContent).toBe('voter');
    expect(screen.getByTestId('engine-status-go-1').textContent).toBe('stopped');
  });

  it('an instance that is not running cannot be made active', async () => {
    const setActive = vi.spyOn(api, 'setActiveEngine').mockResolvedValue(undefined as never);
    render(<EngineSwitcher />);
    fireEvent.click(await screen.findByTitle('Switch active engine instance'));
    const row = screen.getByTestId('engine-row-go-1') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    fireEvent.click(row);
    expect(setActive).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('engine-row-rust-1'));
    expect(setActive).not.toHaveBeenCalled();
    expect(useVisualizerStore.getState().activeEngineId).toBe('rust-1');
    expect(new URL(window.location.href).searchParams.get('instance')).toBe('rust-1');
  });

  it('rust and go have runtime colours', () => {
    expect(RUNTIME_COLOURS.rust).toBeTruthy();
    expect(RUNTIME_COLOURS.go).toBeTruthy();
  });
});
