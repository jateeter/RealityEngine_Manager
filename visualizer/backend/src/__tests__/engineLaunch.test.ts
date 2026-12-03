/**
 * Manager asks CI's launch hook to add or stop a follower (#390,
 * RealityEngine_CI#963); it builds and spawns nothing itself. A fake execFile
 * stands in for the hook, so no process is started.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  addInstance, isFollowerId, isLoadableRuntime, removeInstance, runHook,
  type ExecFileFn, type LaunchConfig,
} from '../engineLaunch.js';

function ciDirWithHook(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ci-'));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'engine-instance.sh'), '#!/usr/bin/env bash\n');
  return dir;
}

function fakeExec(stdout: string, stderr = '', error: Error | null = null) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const exec: ExecFileFn = (file, args, _opts, cb) => { calls.push({ file, args }); cb(error, stdout, stderr); };
  return { exec, calls };
}

describe('engineLaunch', () => {
  it('loads only the followers; a voter starts with its universe', () => {
    expect(isLoadableRuntime('rust')).toBe(true);
    expect(isLoadableRuntime('go')).toBe(true);
    for (const r of ['cpp', 'lsp', 'scala', 'fortran', 1, undefined]) expect(isLoadableRuntime(r)).toBe(false);
    expect(isFollowerId('rust-2')).toBe(true);
    expect(isFollowerId('go-1')).toBe(true);
    for (const id of ['cpp-1', 'rust-0', 'rust-1; rm -rf /', '../go-1', 'go-']) expect(isFollowerId(id)).toBe(false);
  });

  it('runs the hook with --json under bash and returns its instance', async () => {
    const instance = { id: 'rust-2', runtime: 'rust', role: 'follower' };
    const { exec, calls } = fakeExec(`progress\n${JSON.stringify({ ok: true, instance, message: 'started' })}\n`);
    const config: LaunchConfig = { ciDir: ciDirWithHook(), bash: '/opt/homebrew/bin/bash', exec };
    const result = await addInstance(config, 'rust');
    expect(result).toEqual({ ok: true, instance, message: 'started' });
    expect(calls[0].file).toBe('/opt/homebrew/bin/bash');
    expect(calls[0].args.slice(1)).toEqual(['add', 'rust', '--json']);
    expect(calls[0].args[0]).toMatch(/scripts\/engine-instance\.sh$/);
  });

  it("passes the hook's own refusal through", async () => {
    const { exec, calls } = fakeExec(JSON.stringify({ ok: false, error: 'cpp-1 is a voter' }), '', new Error('exit 1'));
    const result = await removeInstance({ ciDir: ciDirWithHook(), bash: 'bash', exec }, 'rust-1');
    expect(result).toEqual({ ok: false, error: 'cpp-1 is a voter' });
    expect(calls[0].args.slice(1)).toEqual(['remove', 'rust-1', '--json']);
  });

  it('reports a hook that gives no JSON with the tail of its stderr', async () => {
    const { exec } = fakeExec('', 'line 1\nbuild failed: cargo\n', new Error('Command failed'));
    const result = await runHook({ ciDir: ciDirWithHook(), bash: 'bash', exec }, ['add', 'go'], 1000);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Command failed');
    expect(result.error).toContain('build failed: cargo');
  });

  it('says where it looked when there is no CI checkout', async () => {
    const { exec, calls } = fakeExec('');
    const result = await runHook({ ciDir: '/nonexistent/RealityEngine_CI', bash: 'bash', exec }, ['add', 'go'], 1000);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('RE_CI_DIR');
    expect(calls).toHaveLength(0);
  });
});
