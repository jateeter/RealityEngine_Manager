import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { A2AAsksPanel } from './A2AAsksPanel';
import { api } from '../api';

vi.mock('../api', () => ({
  api: {
    getPEA2AStatus: vi.fn(),
    getPEA2AAsks: vi.fn(),
    resolvePEA2AAsk: vi.fn(),
  },
}));

describe('A2AAsksPanel (K14)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getPEA2AStatus).mockResolvedValue({
      participation: 'active',
      enabled: true,
      reA2aVersion: 're-a2a-v0.1',
      a2aVersion: '1.0.1',
      acsVersion: '0.1.5',
      telemetry: {
        dispatchesTotal: 2,
        dispatchesDelivered: 1,
        dispatchesParked: 1,
        dispatchesFailed: 0,
        ingressTotal: 1,
        ingressCommitted: 1,
        mcpCallsTotal: 1,
      },
      agbom: {
        reA2aVersion: 're-a2a-v0.1',
        a2aVersion: '1.0.1',
        acsVersion: '0.1.5',
        mcpWrapped: true,
        tlsProfile: 'TLSv1.3',
      },
    });
  });

  it('renders pending asks and resolves with distinct approver', async () => {
    vi.mocked(api.getPEA2AAsks).mockResolvedValue({
      asks: [
        {
          askId: 'ask-1',
          dispatchId: 'disp-1',
          sessionId: 'sess-1',
          hook: 'steps/agentTrigger',
          reason: 'requires-distinct-approver',
          preparer: 'prep-1',
          status: 'pending',
        },
      ],
    });
    vi.mocked(api.resolvePEA2AAsk).mockResolvedValue({
      success: true,
      ask: {
        askId: 'ask-1',
        dispatchId: 'disp-1',
        sessionId: 'sess-1',
        hook: 'steps/agentTrigger',
        preparer: 'prep-1',
        approver: 'rev-2',
        status: 'approved',
      },
    });

    render(<A2AAsksPanel />);

    await waitFor(() => {
      expect(screen.getByText('ask-1')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Approver'), { target: { value: 'rev-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      expect(api.resolvePEA2AAsk).toHaveBeenCalledWith('ask-1', 'approve', 'rev-2', undefined);
    });
  });

  it('surfaces distinct-approver refusal errors cleanly', async () => {
    vi.mocked(api.getPEA2AAsks).mockResolvedValue({
      asks: [
        {
          askId: 'ask-2',
          dispatchId: 'disp-2',
          sessionId: 'sess-2',
          hook: 'steps/userMessage',
          preparer: 'prep-1',
          status: 'pending',
        },
      ],
    });
    vi.mocked(api.resolvePEA2AAsk).mockRejectedValue({
      response: { data: { error: 'approver must differ from preparer' } },
    });

    render(<A2AAsksPanel />);
    await waitFor(() => expect(screen.getByText('ask-2')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Approver'), { target: { value: 'prep-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('approver must differ from preparer');
    });
  });
});
