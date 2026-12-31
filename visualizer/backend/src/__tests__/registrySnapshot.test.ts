import { describe, it, expect } from 'vitest';
import { acceptedRegistryInstances } from '../registrySnapshot.js';
describe('registry snapshot continuity (a00debf)', () => {
  it('preserves the known-good list on empty, missing or malformed snapshots', () => {
    const known = [{ id: 'cpp-1', status: 'running' }];
    for (const fresh of [[], undefined, null, {}]) {
      const accepted = acceptedRegistryInstances(fresh as any);
      expect(accepted).toBeNull(); expect(accepted ?? known).toBe(known);
    }
  });
  it('accepts nonempty removal and stopped tombstones without borrowing another engine', () => {
    const remaining = [{ id: 'lsp-1', status: 'running' }];
    expect(acceptedRegistryInstances(remaining)).toBe(remaining);
    const stopped = [{ id: 'cpp-1', status: 'stopped' }];
    expect(acceptedRegistryInstances(stopped)).toBe(stopped);
  });
});
