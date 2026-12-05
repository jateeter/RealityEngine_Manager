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
vi.mock('../../api', () => ({ api: { getFrameStarters: () => getFrameStarters(),
  setFrameStarter: (id: string, role: string, oracle: string | null) => setFrameStarter(id, role, oracle) } }));

import { AgenticWorkflowSection } from '../AgenticWorkflowSection';

describe('AgenticWorkflowSection', () => {
  beforeEach(() => { getFrameStarters.mockClear(); setFrameStarter.mockClear(); });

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
});
