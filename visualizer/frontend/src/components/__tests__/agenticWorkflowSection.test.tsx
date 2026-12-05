// Visualizer Settings › Agentic workflow (RealityEngine_CI#972): the section
// shows each PE's starter as the PE reads it and switches through the backend.
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rows = [
  { id: 'cpp-1', runtime: 'cpp', role: 'voter', supported: true, starter: 'oracle', oracle: null,
    counts: { started: 4, resumed: 2, closed: 3, concurrences: 8, divergences: 0, undelivered: 0, pending: 0, errors: 0 } },
  { id: 'lsp-1', runtime: 'lsp', role: 'voter', supported: true, starter: 'off', oracle: null,
    counts: { started: 0, resumed: 0, closed: 0, concurrences: 0, divergences: 0, undelivered: 0, pending: 0, errors: 0 } },
  { id: 'rust-1', runtime: 'rust', role: 'follower', supported: false },
];
const getFrameStarters = vi.fn(async () => ({ instances: rows }));
const setFrameStarter = vi.fn(async (_id: string, _role: string, _oracle: string | null) => ({}));
const setFrameSelect = vi.fn(async (_select: Array<{ machine: string; sequence?: string }>) => ({ instances: [] }));
vi.mock('../../api', () => ({ api: { getFrameStarters: () => getFrameStarters(),
  getAllMachines: async () => [{ id: 'm-1', name: 'Alpha' }, { id: 'm-2', name: 'Beta' }],
  setFrameSelect: (select: Array<{ machine: string; sequence?: string }>) => setFrameSelect(select),
  setFrameStarter: (id: string, role: string, oracle: string | null) => setFrameStarter(id, role, oracle) } }));

import { AgenticWorkflowSection } from '../AgenticWorkflowSection';

describe('AgenticWorkflowSection', () => {
  beforeEach(() => { getFrameStarters.mockClear(); setFrameStarter.mockClear(); setFrameSelect.mockClear(); });

  it("shows each PE's role, an oracle's agreement, and a follower without the starter as unsupported", async () => {
    render(<AgenticWorkflowSection open />);
    await screen.findByTestId('frame-starter-cpp-1');
    expect((screen.getByLabelText('cpp-1 frame starter') as HTMLSelectElement).value).toBe('oracle');
    expect(screen.getByTestId('frame-starter-cpp-1').textContent).toContain('8 concur');
    expect(screen.getByTestId('frame-starter-rust-1').textContent).toContain('unsupported');
  });

  it('makes a PE a delegate of the running oracle', async () => {
    render(<AgenticWorkflowSection open />);
    fireEvent.change(await screen.findByLabelText('lsp-1 frame starter'), { target: { value: 'delegate' } });
    await waitFor(() => expect(setFrameStarter).toHaveBeenCalledWith('lsp-1', 'delegate', 'cpp-1'));
  });

  it('shows that nothing is framed, and frames a chosen machine on every PE', async () => {
    render(<AgenticWorkflowSection open />);
    expect((await screen.findByTestId('frame-select-list')).textContent).toContain('Nothing is framed');
    await screen.findByRole('option', { name: 'Beta' });
    fireEvent.change(screen.getByLabelText('machine to frame'), { target: { value: 'Beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Frame' }));
    await waitFor(() => expect(setFrameSelect).toHaveBeenCalledWith([{ machine: 'Beta' }]));
  });
});
