/**
 * Visualizer Settings › Machines (#390), against a stubbed `GET /api/machines`:
 * it lists exactly the active engine's machines, grouped by domain, reloads on
 * an engine switch, and drives what api.getMachines() hands every view.
 */
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MachineSelectSection } from '../MachineSelectSection';
import { api } from '../../api';
import { useVisualizerStore } from '../../store';
import type { Machine } from '../../types';

const machine = (id: string, name: string, category?: string) =>
  ({ id, name, description: '', metadata: category ? { category } : {} }) as unknown as Machine;

const ON_CPP = [machine('m1', 'Thermal Watch', 'built-space'), machine('m2', 'Sleep Rhythm', 'health-personal')];
const ON_GO = [machine('g1', 'Grid Balance')];

let current: Machine[] = ON_CPP;

beforeEach(() => {
  current = ON_CPP;
  // The stubbed GET /api/machines: what the active engine holds.
  vi.spyOn(api, 'getAllMachines').mockImplementation(async () => current);
  localStorage.clear();
  useVisualizerStore.setState({ activeEngineId: 'cpp-1', machineSelections: {}, machinesVersion: 0 });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('MachineSelectSection', () => {
  it("lists exactly the active engine's machines, by domain", async () => {
    render(<MachineSelectSection open />);
    await screen.findByTestId('machine-select-m1');
    expect(screen.getByTestId('machine-select-m2')).toBeTruthy();
    expect(screen.queryByTestId('machine-select-g1')).toBeNull();
    expect(screen.getByTestId('machine-select-domain-builtspace').textContent).toContain('Thermal Watch');
    expect(screen.getByTestId('machine-select-summary').textContent).toMatch(/Every machine on cpp-1 is in view \(2\)/);
  });

  it('a selection narrows what api.getMachines() gives every view', async () => {
    render(<MachineSelectSection open />);
    fireEvent.click(await screen.findByTestId('machine-select-m1'));
    expect((await api.getMachines()).map(m => m.id)).toEqual(['m1']);
    fireEvent.click(screen.getByText('Clear'));
    expect((await api.getMachines()).map(m => m.id)).toEqual(['m1', 'm2']);
  });

  it('reloads on an engine switch, marks an absent selection, and restores it on return', async () => {
    render(<MachineSelectSection open />);
    fireEvent.click(await screen.findByTestId('machine-select-m2'));

    current = ON_GO;
    act(() => {
      useVisualizerStore.getState().setActiveEngineId('go-1');
      window.dispatchEvent(new CustomEvent('re:engine-switched', { detail: { id: 'go-1' } }));
    });
    await screen.findByTestId('machine-select-g1');
    expect(screen.queryByTestId('machine-select-m2')).toBeNull();
    expect(screen.queryByTestId('machine-select-absent')).toBeNull(); // go-1 has its own, empty selection

    current = ON_CPP;
    act(() => {
      useVisualizerStore.getState().setActiveEngineId('cpp-1');
      window.dispatchEvent(new CustomEvent('re:engine-switched', { detail: { id: 'cpp-1' } }));
    });
    await waitFor(() => expect((screen.getByTestId('machine-select-m2') as HTMLInputElement).checked).toBe(true));

    // A selected machine this engine no longer holds is marked, not dropped.
    current = [ON_CPP[0]];
    act(() => { window.dispatchEvent(new CustomEvent('re:engine-switched', { detail: { id: 'cpp-1' } })); });
    const absent = await screen.findByTestId('machine-select-absent');
    expect(absent.textContent).toContain('Sleep Rhythm');
    expect(useVisualizerStore.getState().machineSelections['cpp-1'].map(m => m.id)).toEqual(['m2']);
  });

  it('select all takes what the search shows', async () => {
    render(<MachineSelectSection open />);
    await screen.findByTestId('machine-select-m1');
    fireEvent.change(screen.getByLabelText('Search machines'), { target: { value: 'sleep' } });
    fireEvent.click(screen.getByText('Select all'));
    expect(useVisualizerStore.getState().machineSelections['cpp-1'].map(m => m.id)).toEqual(['m2']);
  });
});
