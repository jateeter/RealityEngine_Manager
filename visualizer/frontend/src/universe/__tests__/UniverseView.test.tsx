import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../universeApi', async (orig) => {
  const real = await orig<typeof import('../universeApi')>();
  return { ...real, universeApi: { summary: vi.fn(), machines: vi.fn(), perception: vi.fn() } };
});
vi.mock('../../localai/LocalAIPanel', () => ({ LocalAIPanel: () => <div data-testid="localai-panel" /> }));

import { UniverseView } from '../UniverseView';
import { corpusRows, differingCells, universeApi, type MachineRow, type Summary } from '../universeApi';

const api = universeApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const row = (name: string, offset = 0, extra: Partial<MachineRow> = {}): MachineRow => ({
  id: `${name}-id`, name, category: 'energy', input: { offset, length: 4 }, output: { offset: offset + 4, length: 2 },
  sequences: 1, events: 3, activeEvents: 1, justMatched: 0, ...extra,
});
const summary: Summary = {
  at: '2026-12-04T00:00:00Z',
  instances: [
    { id: 'cpp-1', runtime: 'cpp', role: 'voter', status: 'running', machines: { count: 2, byCategory: { energy: 2 } },
      re: { clock: { lamport: 7, step: 1 }, activeEvents: 2, justMatched: 1 },
      pe: { globalStep: 3, dimension: 16, cellsSet: 2, sources: 1, lastPush: null, auto: null }, errors: [] },
    { id: 'go-1', runtime: 'go', role: 'follower', status: 'running', machines: { count: 1, byCategory: { energy: 1 } },
      re: { clock: null, activeEvents: 0, justMatched: 0 }, pe: null, errors: ['/api/state answered 404'] },
    { id: 'rust-1', runtime: 'rust', role: 'follower', status: 'stopped', machines: null, re: null, pe: null, errors: [] },
  ],
};

afterEach(() => vi.clearAllMocks());

describe('corpus rows', () => {
  it('matches machines by name and marks the ones that differ', () => {
    const rows = corpusRows({ a: [row('M1'), row('M2', 8)], b: [row('M1'), row('M2', 12)], c: [row('M1')] });
    expect(rows.map(r => [r.name, r.differs])).toEqual([['M1', false], ['M2', true]]);
    expect(corpusRows({ a: [row('M1')], b: [row('M1', 4)] })[0].differs).toBe(true);
  });
  it('finds the cells where the engines differ, absent as zero', () => {
    expect([...differingCells({ a: [[1, 1], [3, 2]], b: [[1, 1], [3, 1], [5, 1]] })].sort()).toEqual([3, 5]);
    expect(differingCells({ a: [[1, 1]] }).size).toBe(0);
  });
});

describe('the Universe view', () => {
  it('shows every instance, compares the running ones, and lists each corpus side by side', async () => {
    api.summary.mockResolvedValue(summary);
    api.machines.mockImplementation(async (id: string) => ({ id, activeError: null,
      machines: id === 'cpp-1' ? [row('M1', 0, { justMatched: 1 }), row('M2', 8)] : [row('M1')] }));
    render(<UniverseView />);
    expect(await screen.findByTestId('uv-card-rust-1')).toBeTruthy();
    expect(within(screen.getByTestId('uv-card-go-1')).getByText(/1 read failed/)).toBeTruthy();
    await waitFor(() => expect(api.machines).toHaveBeenCalledTimes(2));
    expect(api.machines.mock.calls.map(c => c[0]).sort()).toEqual(['cpp-1', 'go-1']);
    const table = await screen.findByTestId('uv-corpus');
    await waitFor(() => expect(within(table).getByText('M2')).toBeTruthy());
    expect(within(table).getByText('absent')).toBeTruthy();
    expect(within(table).getByText(/2 machines · 1 differ/)).toBeTruthy();
  });

  it('draws each input space and lists reality events', async () => {
    api.summary.mockResolvedValue(summary);
    api.machines.mockResolvedValue({ id: 'x', activeError: null, machines: [row('M1')] });
    api.perception.mockImplementation(async (id: string) => ({
      id, peError: null, reError: null,
      pe: { globalStep: 3, dimension: 16, matchAlgorithm: 'gte', lastPush: null, set: 2, cells: [[1, 1], [9, 1]], truncated: false,
        sources: [{ id: 's', name: 'S', type: 'test', active: true, machineId: null, region: { offset: 0, length: 4 } }] },
      re: { activeEvents: [{ machineId: 'M1-id', sequenceId: 'seq', eventId: 'e1', isInitial: false, justMatched: true }], isreHistory: [], isreHistoryTotal: 0 },
    }));
    render(<UniverseView />);
    await screen.findByTestId('uv-card-cpp-1');
    fireEvent.click(screen.getByTestId('uv-tab-input'));
    expect(await screen.findByTestId('uv-strip-cpp-1')).toBeTruthy();
    expect(await screen.findByTestId('uv-strip-go-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('uv-tab-events'));
    const col = await screen.findByTestId('uv-events-cpp-1');
    await waitFor(() => expect(within(col).getByText(/★ M1/)).toBeTruthy());
  });

  it('drops an engine from the comparison when unticked, and carries localAI', async () => {
    api.summary.mockResolvedValue(summary);
    api.machines.mockResolvedValue({ id: 'x', activeError: null, machines: [] });
    render(<UniverseView />);
    await screen.findByTestId('uv-card-cpp-1');
    await waitFor(() => expect(api.machines).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByLabelText('compare go-1'));
    expect(screen.getByText(/comparing cpp-1$/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('uv-tab-localai'));
    expect(screen.getByTestId('localai-panel')).toBeTruthy();
  });
});
