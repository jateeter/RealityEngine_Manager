/**
 * UniverseView & comparison helper tests (RealityEngine_Manager#393).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  buildCorpusComparison,
  findInputSpaceDiffCells,
  groupMachinesByDomain,
  formatRegion,
} from '../comparison';
import { UniverseView } from '../UniverseView';
import {
  universeApi,
  type UniverseMachinesResponse,
  type UniverseOverviewResponse,
  type UniversePerceptionResponse,
} from '../universeApi';
import { localaiApi } from '../../localai/localaiApi';
import { useVisualizerStore } from '../../store';

const OVERVIEW_FIXTURE: UniverseOverviewResponse = {
  fetchedAt: '2026-12-30T00:00:00.000Z',
  readOnly: true,
  instanceCount: 3,
  runningCount: 2,
  instances: [
    {
      id: 'cpp-1',
      runtime: 'cpp',
      role: 'voter',
      status: 'running',
      running: true,
      instanceUuid: 'uuid-cpp-1',
      reClock: 42,
      machineCount: 2,
      machinesByCategory: { safety: 1, telemetry: 1 },
      activeEventCount: 1,
      justMatchedCount: 1,
      peStep: 9,
      perceptionDimension: 8,
      inputCellsSet: 2,
      sourcesCount: 1,
      sources: [{ id: 's1', name: 'sensor-alpha', kind: 'sensor', active: true, offset: 0, length: 4 }],
      reError: null,
      peError: null,
      allocationMap: null,
    },
    {
      id: 'rust-1',
      runtime: 'rust',
      role: 'voter',
      status: 'running',
      running: true,
      instanceUuid: 'uuid-rust-1',
      reClock: 42,
      machineCount: 2,
      machinesByCategory: { safety: 1, telemetry: 1 },
      activeEventCount: 0,
      justMatchedCount: 0,
      peStep: 9,
      perceptionDimension: 8,
      inputCellsSet: 1,
      sourcesCount: 1,
      sources: [{ id: 's1', name: 'sensor-alpha', kind: 'sensor', active: true, offset: 0, length: 4 }],
      reError: null,
      peError: null,
      allocationMap: null,
    },
    {
      id: 'go-1',
      runtime: 'go',
      role: 'follower',
      status: 'stopped',
      running: false,
      instanceUuid: 'uuid-go-1',
      reClock: null,
      machineCount: 0,
      machinesByCategory: {},
      activeEventCount: 0,
      justMatchedCount: 0,
      peStep: null,
      perceptionDimension: null,
      inputCellsSet: 0,
      sourcesCount: 0,
      sources: [],
      reError: null,
      peError: null,
      allocationMap: null,
    },
  ],
};

const MACHINES_BY_ID: Record<string, UniverseMachinesResponse> = {
  'cpp-1': {
    instanceId: 'cpp-1',
    runtime: 'cpp',
    role: 'voter',
    status: 'running',
    readOnly: true,
    reClock: 42,
    machineCount: 2,
    machinesByCategory: { safety: 1, telemetry: 1 },
    machines: [
      {
        id: 'm-1',
        name: 'alpha-guard',
        category: 'safety',
        domain: 'safety',
        input: { offset: 0, length: 4 },
        output: { offset: 10, length: 2 },
        activeEvents: [{ eventId: 'ev-a', step: 42 }],
        justMatchedEvents: [{ eventId: 'ev-m', step: 42 }],
      },
      {
        id: 'm-2',
        name: 'beta-only-cpp',
        category: 'telemetry',
        domain: 'telemetry',
        input: { offset: 4, length: 2 },
        output: { offset: 12, length: 1 },
        activeEvents: [],
        justMatchedEvents: [],
      },
    ],
    isreHistory: [
      { stepNumber: 8, length: 256, nonZero: [{ index: 0, value: 1 }, { index: 2, value: 0.5 }], nonZeroCells: 2 },
      { stepNumber: 9, length: 256, nonZero: [{ index: 0, value: 1 }, { index: 3, value: 0.75 }], nonZeroCells: 2 },
    ],
    reError: null,
  },
  'rust-1': {
    instanceId: 'rust-1',
    runtime: 'rust',
    role: 'voter',
    status: 'running',
    readOnly: true,
    reClock: 42,
    machineCount: 1,
    machinesByCategory: { safety: 1 },
    machines: [
      {
        id: 'm-1-rust',
        name: 'alpha-guard',
        category: 'safety',
        domain: 'safety',
        input: { offset: 0, length: 4 },
        output: { offset: 20, length: 2 },
        activeEvents: [],
        justMatchedEvents: [],
      },
    ],
    isreHistory: [
      { stepNumber: 9, length: 256, nonZero: [{ index: 0, value: 1 }], nonZeroCells: 1 },
    ],
    reError: null,
  },
};

const PERCEPTION_BY_ID: Record<string, UniversePerceptionResponse> = {
  'cpp-1': {
    instanceId: 'cpp-1',
    runtime: 'cpp',
    role: 'voter',
    status: 'running',
    readOnly: true,
    step: 9,
    perceptionDimension: 8,
    assembledVector: [1, 0, 0.5, 0, 0, 0, 0, 0],
    nonZeroCells: 2,
    sources: [{ id: 's1', name: 'sensor-alpha', kind: 'sensor', active: true, offset: 0, length: 4 }],
    peError: null,
  },
  'rust-1': {
    instanceId: 'rust-1',
    runtime: 'rust',
    role: 'voter',
    status: 'running',
    readOnly: true,
    step: 9,
    perceptionDimension: 8,
    assembledVector: [1, 0, 0, 0, 0, 0, 0, 0],
    nonZeroCells: 1,
    sources: [{ id: 's1', name: 'sensor-alpha', kind: 'sensor', active: true, offset: 0, length: 4 }],
    peError: null,
  },
};

describe('universe comparison helpers', () => {
  it('matches machines by name and marks missing machines and differing regions neutrally', () => {
    const rows = buildCorpusComparison(['cpp-1', 'rust-1'], {
      'cpp-1': MACHINES_BY_ID['cpp-1'].machines,
      'rust-1': MACHINES_BY_ID['rust-1'].machines,
    });
    expect(rows.map((r) => r.name)).toEqual(['alpha-guard', 'beta-only-cpp']);
    expect(rows[0].missingOnAny).toBe(false);
    expect(rows[0].regionDiffers).toBe(true);
    expect(rows[1].missingOnAny).toBe(true);
    expect(rows[1].regionDiffers).toBe(false);
    expect(formatRegion({ offset: 0, length: 4 })).toBe('[0..4) (4)');
    expect(formatRegion(null)).toBe('—');
  });

  it('finds differing input-space cells across compared PEs', () => {
    const diff = findInputSpaceDiffCells([PERCEPTION_BY_ID['cpp-1'], PERCEPTION_BY_ID['rust-1']]);
    expect(diff.diffCells).toEqual([2]);
    expect(diff.diffSet.has(2)).toBe(true);
    expect(diff.diffSet.has(0)).toBe(false);
  });

  it('groups machines by category/domain alphabetically', () => {
    const groups = groupMachinesByDomain(MACHINES_BY_ID['cpp-1'].machines);
    expect(groups.map((g) => g.domain)).toEqual(['safety', 'telemetry']);
    expect(groups[0].machines[0].name).toBe('alpha-guard');
  });
});

describe('UniverseView', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useVisualizerStore.setState({ currentView: 'universe' });
    vi.restoreAllMocks();
    vi.spyOn(universeApi, 'overview').mockResolvedValue(OVERVIEW_FIXTURE);
    vi.spyOn(universeApi, 'machines').mockImplementation(async (id) => MACHINES_BY_ID[id]);
    vi.spyOn(universeApi, 'perception').mockImplementation(async (id) => PERCEPTION_BY_ID[id]);
    vi.spyOn(localaiApi, 'overview').mockResolvedValue({
      localai: 'https://127.0.0.1:8080',
      status: null,
      statusError: null,
      agent: null,
      agentError: null,
    });
    vi.spyOn(localaiApi, 'documents').mockResolvedValue({
      collection: 'localai_docs',
      points: 0,
      sources: [],
    });
  });

  it('renders engine cards with per-card hidden-by-default exposable domain tree navigators', async () => {
    const user = userEvent.setup();
    render(<UniverseView />);

    await waitFor(() => {
      expect(screen.getByTestId('universe-engine-card-cpp-1')).toBeInTheDocument();
    });

    const cppCard = screen.getByTestId('universe-engine-card-cpp-1');
    const rustCard = screen.getByTestId('universe-engine-card-rust-1');
    const goCard = screen.getByTestId('universe-engine-card-go-1');

    // Stopped engine checkbox is disabled; running engines are compared by default.
    expect(within(cppCard).getByTestId('universe-compare-cpp-1')).toBeChecked();
    expect(within(rustCard).getByTestId('universe-compare-rust-1')).toBeChecked();
    expect(within(goCard).getByTestId('universe-compare-go-1')).toBeDisabled();

    // Owner requirement (#393): every engine card's domain tree navigator starts HIDDEN.
    const cppToggle = within(cppCard).getByTestId('domain-tree-toggle');
    const rustToggle = within(rustCard).getByTestId('domain-tree-toggle');
    expect(cppToggle).toHaveAttribute('aria-expanded', 'false');
    expect(rustToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('universe-domain-tree-cpp-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('universe-domain-tree-rust-1')).not.toBeInTheDocument();

    // Exposing cpp-1's tree shows its domain groups without opening rust-1's tree.
    await user.click(cppToggle);
    expect(cppToggle).toHaveAttribute('aria-expanded', 'true');
    const cppTree = screen.getByTestId('universe-domain-tree-cpp-1');
    expect(cppTree).toBeInTheDocument();
    expect(within(cppTree).getByText(/safety \(1\)/)).toBeInTheDocument();
    expect(within(cppTree).getByText(/alpha-guard/)).toBeInTheDocument();
    expect(rustToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('universe-domain-tree-rust-1')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('re-viz-universe-card-tree-cpp-1')).toBe('true');

    // Unchecking rust-1 removes its column from comparison; section tabs filter views.
    await user.click(within(rustCard).getByTestId('universe-compare-rust-1'));
    expect(within(rustCard).getByTestId('universe-compare-rust-1')).not.toBeChecked();
    await user.click(screen.getByTestId('universe-tab-localai'));
    expect(screen.queryByTestId('universe-corpus-section')).not.toBeInTheDocument();
    expect(screen.getByTestId('universe-localai-section')).toBeInTheDocument();
  });

  it('renders corpus diff markers, input space differing-cell markers, reality events, ISRE history, and localAI panel', async () => {
    render(<UniverseView />);

    await waitFor(() => {
      expect(screen.getByTestId('corpus-row-alpha-guard')).toBeInTheDocument();
    });

    // Corpus comparison marks region difference and missing machine neutrally.
    expect(screen.getByTestId('corpus-row-alpha-guard')).toHaveAttribute('data-diff', 'region');
    expect(screen.getByTestId('corpus-row-beta-only-cpp')).toHaveAttribute('data-diff', 'missing');

    // Input space flags cell 2 as differing between cpp-1 and rust-1.
    expect(screen.getByTestId('input-space-diff-summary').textContent).toContain('1 differing cell(s): 2');
    const cppStrip = screen.getByTestId('input-space-engine-cpp-1');
    expect(cppStrip.querySelector('[data-cell="2"]')).toHaveAttribute('data-diff', 'true');
    expect(cppStrip.querySelector('[data-cell="0"]')).toHaveAttribute('data-diff', 'false');

    // Reality events & ISRE history show matched/active event ids and sparse cell entries.
    const cppEvents = screen.getByTestId('reality-events-engine-cpp-1');
    expect(cppEvents.textContent).toContain('ev-m');
    expect(cppEvents.textContent).toContain('ev-a');
    expect(cppEvents.textContent).toContain('[3]=0.75');

    // Relocated localAI panel (#298) is hosted inside Universe view.
    expect(screen.getByTestId('universe-localai-section')).toBeInTheDocument();
    expect(screen.getByTestId('localai-panel')).toBeInTheDocument();
    expect(screen.getByTestId('universe-readonly-badge').textContent).toBe('read-only');
  });
  it('requests each compared engine\'s corpus once while it is loading (#393 live run, 2027-01-01)', async () => {
    // Each landing response re-ran the detail effect, which requested every
    // compared engine whose corpus had not arrived yet again: many concurrent
    // 24 MB reads per refresh, and the backend's small reads timed out.
    const release: Array<() => void> = [];
    const machines = vi.spyOn(universeApi, 'machines').mockImplementation(
      (id) => new Promise((resolve) => release.push(() => resolve(MACHINES_BY_ID[id]))),
    );
    render(<UniverseView />);
    await waitFor(() => expect(screen.getByTestId('universe-engine-card-cpp-1')).toBeInTheDocument());
    // Let the perception reads land and every effect they trigger re-run.
    await new Promise((r) => setTimeout(r, 50));
    const perId = (id: string) => machines.mock.calls.filter(([x]) => x === id).length;
    const compared = [...new Set(machines.mock.calls.map(([x]) => x))];
    expect(compared.length).toBeGreaterThan(0);
    for (const id of compared) expect(perId(id), `${id} corpus requests in flight`).toBe(1);
    release.forEach((r) => r());
    await waitFor(() => expect(screen.getByTestId('universe-corpus-table')).toBeInTheDocument());
  });
});
