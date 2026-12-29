// Visualizer Settings › AAuth verification (RealityEngine_CI AAUTH_PROFILE § 5.5):
// the policy as Manager holds it, each verifier's acknowledgement, and a push.
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const base = { signatureWindowSeconds: 60, requireNonce: false, requireAlg: false };
const status = (policy = base, state: 'applied' | 'stale' = 'applied') => ({
  policy, bounds: { min: 1, max: 3600 },
  verifiers: [
    { name: 'lifecycle', url: 'https://lifecycle.test/', state, checkedAt: 't' },
    { name: 'localai', url: 'https://localai.test/', state: 'stale' as const, error: '401 unauthorized', checkedAt: 't' },
  ],
});
const getAauthPolicy = vi.fn(async () => status());
const setAauthPolicy = vi.fn(async (p: typeof base) => status(p));
vi.mock('../../api', () => ({ api: { getAauthPolicy: () => getAauthPolicy(), setAauthPolicy: (p: typeof base) => setAauthPolicy(p) } }));

import { AauthVerificationSection } from '../AauthVerificationSection';

describe('AauthVerificationSection', () => {
  beforeEach(() => { getAauthPolicy.mockClear(); setAauthPolicy.mockClear(); });

  it('shows the policy in force and each verifier, stale with its reason', async () => {
    render(<AauthVerificationSection open />);
    expect(((await screen.findByLabelText(/Signature window/)) as HTMLInputElement).value).toBe('60');
    expect(screen.getByTestId('aauth-verifier-lifecycle').textContent).toContain('applied');
    expect(screen.getByTestId('aauth-verifier-localai').textContent).toContain('stale');
    expect(screen.getByTestId('aauth-verifier-localai').textContent).toContain('401 unauthorized');
    expect(screen.getByRole('button', { name: 'Apply to verifiers' })).toHaveProperty('disabled', true);
  });

  it('pushes a change and warns when a parameter is required', async () => {
    render(<AauthVerificationSection open />);
    fireEvent.change(await screen.findByLabelText(/Signature window/), { target: { value: '30' } });
    fireEvent.click(screen.getByLabelText(/nonce/));
    expect(screen.getByTestId('aauth-strict-warning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to verifiers' }));
    await waitFor(() => expect(setAauthPolicy).toHaveBeenCalledWith({ signatureWindowSeconds: 30, requireNonce: true, requireAlg: false }));
  });

  it('refuses a window out of bounds before sending it', async () => {
    render(<AauthVerificationSection open />);
    fireEvent.change(await screen.findByLabelText(/Signature window/), { target: { value: '3601' } });
    expect(screen.getByRole('alert').textContent).toContain('1 to 3600');
    expect(screen.getByRole('button', { name: 'Apply to verifiers' })).toHaveProperty('disabled', true);
  });
});
