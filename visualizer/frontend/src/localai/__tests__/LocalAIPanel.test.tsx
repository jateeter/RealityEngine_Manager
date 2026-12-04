import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../localaiApi', async (orig) => {
  const real = await orig<typeof import('../localaiApi')>();
  return {
    ...real,
    localaiApi: {
      overview: vi.fn(), documents: vi.fn(), addText: vi.fn(), addFile: vi.fn(),
      remove: vi.fn(), inspect: vi.fn(), agentTurn: vi.fn(), openclawAgents: vi.fn(),
    },
  };
});

import { LocalAIPanel } from '../LocalAIPanel';
import { localaiApi, removeWarning, type Overview } from '../localaiApi';

const api = localaiApi as unknown as Record<string, ReturnType<typeof vi.fn>>;

const overview: Overview = {
  localai: 'https://localhost:4000',
  status: {
    embedder: { model: 'embeddinggemma-2:270m', dim: 768 },
    collections: [{ logical: 'localai_docs', kind: 'alias', physical: 'p', model: 'm', dim: 768, points: 3, state: 'ok', why: null }],
    error: null,
    seed: { enabled: true, directory: '/app/data/health/documents', tag: 'data/health/documents',
      last: { at: '2026-12-04T00:00:00Z', results: [{ collection: 'localai_docs', expected: 2, added: 0, removed: 0, kept: 2, foreign: 0 }], error: null } },
  },
  statusError: null,
  agent: { model: 'nemotron-3-nano:4b-mlx', tools: [{ name: 'health_search', description: 'Search health.\nmore' }] },
  agentError: null,
};

function setup() {
  api.overview.mockResolvedValue(overview);
  api.documents.mockResolvedValue({ collection: 'localai_docs', points: 3, sources: [
    { source: 'health/hrv.md', chunks: 2, seed: true, ingestedAt: null },
    { source: 'notes.md', chunks: 1, seed: false, ingestedAt: '2026-12-04T01:00:00Z' },
  ] });
  api.openclawAgents.mockResolvedValue({ config: '/oc/openclaw.json', gateway: { url: null, asked: false, error: 'no gateway token', served: null },
    agents: [{ id: 'a-1', name: 'A', model: 'ollama/m', machine: { id: 'M1', name: 'M', domain: 'health' }, idShortened: false, clone: false, loaded: null }] });
}

afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); });

describe('removeWarning', () => {
  it('says a default-corpus source returns while the seed is on', () => {
    const row = { source: 'health/hrv.md', chunks: 2, seed: true as const, ingestedAt: null };
    expect(removeWarning(row, true)).toContain('returns at the next localAI start');
    expect(removeWarning(row, false)).toContain('stays removed');
    expect(removeWarning({ ...row, seed: false }, true)).not.toContain('default corpus');
  });
});

describe('LocalAIPanel', () => {
  it('shows the status and each source with its origin', async () => {
    setup();
    render(<LocalAIPanel />);
    expect(await screen.findByText('notes.md')).toBeTruthy();
    expect(screen.getByText('default corpus')).toBeTruthy();
    expect(screen.getByText('added by hand')).toBeTruthy();
    expect(screen.getByText(/2 expected, 0 added, 2 kept/)).toBeTruthy();
  });

  it('removes a source only after confirmation, and reports that a seed source returns', async () => {
    setup();
    api.remove.mockResolvedValue({ collection: 'localai_docs', source: 'health/hrv.md', deleted: 2, seed: true, returnsOnRestart: true });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<LocalAIPanel />);
    fireEvent.click(await screen.findByLabelText('remove health/hrv.md'));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('remove health/hrv.md'));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('localai_docs', 'health/hrv.md'));
    expect(await screen.findByText(/returns at the next localAI start/)).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('inspects a question without confirmation and lists the scored chunks', async () => {
    setup();
    api.inspect.mockResolvedValue({ chunks: [{ source: 'notes.md', score: 0.9291, seed: false, text: 'walk after lunch' }] });
    render(<LocalAIPanel />);
    fireEvent.change(await screen.findByLabelText('inspect question'), { target: { value: 'walk' } });
    fireEvent.click(screen.getByText('Inspect'));
    expect(await screen.findByText('0.929')).toBeTruthy();
    expect(api.inspect).toHaveBeenCalledWith('localai_docs', 'walk', 5);
  });

  it('runs an agent turn and shows its tool calls, and lists the OpenClaw agents', async () => {
    setup();
    api.agentTurn.mockResolvedValue({ answer: 'HRV reflects recovery.', tool_calls_made: 1,
      tool_calls: [{ name: 'health_search', args: { query: 'hrv' }, result: 'stress and hrv' }] });
    render(<LocalAIPanel />);
    fireEvent.click(await screen.findByText('Agents'));
    expect(await screen.findByText('M1')).toBeTruthy();
    expect(screen.getByText(/Loaded state unknown: no gateway token/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('agent message'), { target: { value: 'what does hrv reflect?' } });
    fireEvent.click(screen.getByText('Run a turn'));
    expect(await screen.findByText('HRV reflects recovery.')).toBeTruthy();
    expect(screen.getByText('1 tool call')).toBeTruthy();
    expect(screen.getAllByText('health_search').length).toBeGreaterThan(0);
  });
});
