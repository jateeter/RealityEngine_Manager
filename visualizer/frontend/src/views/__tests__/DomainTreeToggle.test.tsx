import React, { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DOMAIN_TREE_VISIBILITY_KEY } from '../../hooks/useDomainTreeVisibility';
import { rescaleCoordinate } from '../../components/MachineGraphView';
import type { Machine } from '../../types';

// ── Mock child components & external dependencies ─────────────────────────────

const SAMPLE_MACHINES: Machine[] = [
  {
    id: 'machine-ifrs-sec01',
    name: 'IFRS_Sec01_Verifier',
    description: 'IFRS compliance verification machine',
    isExample: false,
    sequenceCount: 2,
    totalEvents: 4,
    inputDimension: 8,
    outputDimension: 4,
    sequences: [
      { id: 'seq-1', name: 'Disclosure_Complete', eventCount: 2 },
      { id: 'seq-2', name: 'Disclosure_Gap', eventCount: 2 },
    ],
  } as unknown as Machine,
  {
    id: 'machine-energy-grid01',
    name: 'Energy_Grid_Monitor',
    description: 'Energy substation load monitor',
    isExample: true,
    sequenceCount: 1,
    totalEvents: 2,
    inputDimension: 8,
    outputDimension: 4,
    sequences: [
      { id: 'seq-e1', name: 'Feeder_Overload', eventCount: 2 },
    ],
  } as unknown as Machine,
];

let storeMachines: Machine[] = [...SAMPLE_MACHINES];
const mockSetMachines = vi.fn((next: Machine[]) => { storeMachines = next; });

vi.mock('../../store', () => {
  const hook: any = (selector?: (s: any) => any) => {
    const state = {
      machines: storeMachines,
      setMachines: mockSetMachines,
      machinesVersion: 0,
    };
    return selector ? selector(state) : state;
  };
  hook.getState = () => ({ machines: storeMachines, setMachines: mockSetMachines, machinesVersion: 0 });
  return { useVisualizerStore: hook };
});

vi.mock('../../api', () => ({
  api: {
    getMachines: vi.fn(async () => SAMPLE_MACHINES),
  },
}));

vi.mock('../../components/EngineSwitcher', () => ({
  EngineSwitcher: () => <div data-testid="mock-engine-switcher" />,
}));

vi.mock('../../components/ViewNav', () => ({
  ViewNav: () => <nav data-testid="mock-view-nav" />,
}));

vi.mock('../../components/SetupToolsMenu', () => ({
  SetupToolsMenu: () => <div data-testid="mock-setup-menu" />,
}));

vi.mock('../../components/MachineGraphView', async () => {
  const actual = await vi.importActual<typeof import('../../components/MachineGraphView')>(
    '../../components/MachineGraphView',
  );
  const MockMachineGraphView: React.FC = () => {
    const [is3D, setIs3D] = useState(false);
    return (
      <div data-testid="mock-machine-graph" data-mode={is3D ? '3d' : '2d'}>
        <button
          type="button"
          data-testid="graph-3d-toggle"
          onClick={() => setIs3D((v) => !v)}
        >
          {is3D ? '3D' : '2D'}
        </button>
      </div>
    );
  };
  return {
    rescaleCoordinate: actual.rescaleCoordinate,
    MachineGraphView: MockMachineGraphView,
  };
});

import RealityEnginePanelView from '../RealityEnginePanelView';
import MachineSelectionView from '../MachineSelectionView';

// ── localStorage + fetch stubs ────────────────────────────────────────────────

const localStorageData: Record<string, string> = {};
const localStorageMock = {
  getItem: (k: string) => (k in localStorageData ? localStorageData[k] : null),
  setItem: (k: string, v: string) => { localStorageData[k] = String(v); },
  removeItem: (k: string) => { delete localStorageData[k]; },
  clear: () => { Object.keys(localStorageData).forEach((k) => delete localStorageData[k]); },
};

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', {
    writable: true,
    configurable: true,
    value: localStorageMock,
  });
  localStorageMock.clear();
  storeMachines = [...SAMPLE_MACHINES];
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ status: 'healthy' }),
  })) as unknown as typeof fetch;
});

describe('Domain tree navigator hide/unhide (Manager#493)', () => {
  it('hides tree so graph panel takes full width, keeps edge tab reachable, and preserves tree state on unhide', async () => {
    render(<RealityEnginePanelView />);

    await waitFor(() => {
      expect(screen.getAllByTestId('tree-row-domain').length).toBeGreaterThan(0);
    });

    const toggle = screen.getByTestId('domain-tree-toggle');
    const main = screen.getByTestId('rep-main');
    const treeRegion = screen.getByTestId('rep-tree-region');

    // Initial state: visible, aria attributes wired to tree region, no edge tab.
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', treeRegion.id);
    expect(treeRegion).not.toHaveAttribute('hidden');
    expect(main).not.toHaveClass('is-tree-hidden');
    expect(screen.queryByTestId('domain-tree-edge-tab')).toBeNull();

    // Mutate tree state before hiding: search query auto-expands domain & machine;
    // select a CES leaf row so expansion + selection + search are all active.
    const searchInput = screen.getByPlaceholderText(/search domains/i) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'IFRS' } });
    await waitFor(() => {
      expect(screen.getByText('Disclosure_Complete')).toBeInTheDocument();
    });
    const cesRow = screen.getByText('Disclosure_Complete').closest('[role="treeitem"]')!;
    fireEvent.click(cesRow);
    expect(cesRow).toHaveAttribute('aria-selected', 'true');
    const machineRow = screen.getByText('IFRS_Sec01_Verifier').closest('[role="treeitem"]')!;
    expect(machineRow).toHaveAttribute('aria-expanded', 'true');

    // Hide the tree via toolbar toggle.
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(treeRegion).toHaveAttribute('hidden');
    expect(treeRegion).toHaveClass('is-hidden');
    expect(main).toHaveClass('is-tree-hidden');
    expect(localStorageMock.getItem(DOMAIN_TREE_VISIBILITY_KEY)).toBe('false');

    // Edge tab is reachable while hidden and points at the same tree region.
    const edgeTab = screen.getByTestId('domain-tree-edge-tab');
    expect(edgeTab.tagName).toBe('BUTTON');
    expect(edgeTab).toHaveAttribute('aria-expanded', 'false');
    expect(edgeTab).toHaveAttribute('aria-controls', treeRegion.id);

    // Switching 2D <-> 3D does not reset the hidden state.
    const modeToggle = screen.getByTestId('graph-3d-toggle');
    fireEvent.click(modeToggle);
    expect(screen.getByTestId('mock-machine-graph')).toHaveAttribute('data-mode', '3d');
    expect(main).toHaveClass('is-tree-hidden');
    expect(screen.getByTestId('domain-tree-edge-tab')).toBeInTheDocument();

    // Unhide via the edge tab and verify tree state (search, expansion, selection) survived.
    fireEvent.click(edgeTab);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(treeRegion).not.toHaveAttribute('hidden');
    expect(main).not.toHaveClass('is-tree-hidden');
    expect(screen.queryByTestId('domain-tree-edge-tab')).toBeNull();
    expect(localStorageMock.getItem(DOMAIN_TREE_VISIBILITY_KEY)).toBe('true');

    expect(searchInput.value).toBe('IFRS');
    const restoredMachine = screen.getByText('IFRS_Sec01_Verifier').closest('[role="treeitem"]')!;
    expect(restoredMachine).toHaveAttribute('aria-expanded', 'true');
    const restoredCes = screen.getByText('Disclosure_Complete').closest('[role="treeitem"]')!;
    expect(restoredCes).toHaveAttribute('aria-selected', 'true');
  });

  it('persists hidden preference in localStorage across remounts', async () => {
    localStorageMock.setItem(DOMAIN_TREE_VISIBILITY_KEY, 'false');

    const { unmount } = render(<RealityEnginePanelView />);
    expect(screen.getByTestId('rep-main')).toHaveClass('is-tree-hidden');
    expect(screen.getByTestId('domain-tree-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('domain-tree-edge-tab')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('domain-tree-edge-tab'));
    expect(localStorageMock.getItem(DOMAIN_TREE_VISIBILITY_KEY)).toBe('true');
    unmount();

    render(<RealityEnginePanelView />);
    expect(screen.getByTestId('rep-main')).not.toHaveClass('is-tree-hidden');
    expect(screen.getByTestId('domain-tree-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('moves focus to the toggle when the tree hides while focused and does not clash with ARIA arrow keys', async () => {
    render(<RealityEnginePanelView />);
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeInTheDocument();
    });

    const tree = screen.getByRole('tree');
    const toggle = screen.getByTestId('domain-tree-toggle');
    tree.focus();
    expect(document.activeElement).toBe(tree);

    // Arrow keys navigate the tree without toggling visibility.
    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    fireEvent.keyDown(tree, { key: 'ArrowRight' });
    expect(screen.getByTestId('rep-main')).not.toHaveClass('is-tree-hidden');

    // Ctrl+B hides the tree while focused -> focus moves cleanly to the toggle button.
    fireEvent.keyDown(tree, { key: 'b', ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('rep-main')).toHaveClass('is-tree-hidden');
      expect(document.activeElement).toBe(toggle);
    });
  });

  it('wires the same shared toggle and persisted preference in MachineSelectionView', async () => {
    render(<MachineSelectionView />);
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeInTheDocument();
    });

    const toggle = screen.getByTestId('domain-tree-toggle');
    const region = screen.getByTestId('msv-tree-region');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', region.id);

    fireEvent.click(toggle);
    expect(region).toHaveAttribute('hidden');
    expect(localStorageMock.getItem(DOMAIN_TREE_VISIBILITY_KEY)).toBe('false');

    const edgeTab = screen.getByTestId('domain-tree-edge-tab');
    fireEvent.click(edgeTab);
    expect(region).not.toHaveAttribute('hidden');
    expect(localStorageMock.getItem(DOMAIN_TREE_VISIBILITY_KEY)).toBe('true');
  });

  it('rescales 2D graph coordinates proportionally on container width change', () => {
    expect(rescaleCoordinate(400, 800, 1200)).toBeCloseTo(600);
    expect(rescaleCoordinate(600, 1200, 800)).toBeCloseTo(400);
    expect(rescaleCoordinate(undefined, 800, 1200)).toBeUndefined();
    expect(rescaleCoordinate(250, 0, 1200)).toBe(250);
  });
});
