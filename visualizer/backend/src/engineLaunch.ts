/**
 * Add or stop an engine instance through CI's launch hook (RealityEngine_Manager#390,
 * RealityEngine_CI#963).
 *
 * Manager builds and spawns nothing itself (RealityEngine_CI
 * docs/BUILD_CONTROL_CONTRACT.md). It runs `scripts/engine-instance.sh` from
 * the RealityEngine_CI checkout beside it, which builds the runtime through CI,
 * starts it as an RE+PE pair in the running universe and registers it in the
 * instance registry, as a voter (Rust and Go vote since 2026-12-09,
 * RealityEngine_CI#839). Manager then sees it on its next instance-registry
 * poll. Only rust and go are loadable: they have no start.sh, so the hook is
 * their launcher; C++, LSP and Scala start and stop with their universe.
 */
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

export const LOADABLE_RUNTIMES = ['rust', 'go'] as const;
export type LoadableRuntime = typeof LOADABLE_RUNTIMES[number];

const LOADABLE_ID = /^(rust|go)-[1-9][0-9]{0,3}$/;

export function isLoadableRuntime(value: unknown): value is LoadableRuntime {
  return typeof value === 'string' && (LOADABLE_RUNTIMES as readonly string[]).includes(value);
}

export function isFollowerId(value: unknown): value is string {
  return typeof value === 'string' && LOADABLE_ID.test(value);
}

export interface HookResult {
  ok: boolean;
  instance?: Record<string, unknown>;
  message?: string;
  error?: string;
}

export type ExecFileFn = (
  file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface LaunchConfig {
  ciDir: string;
  bash: string;
  exec: ExecFileFn;
}

export function launchConfig(env: NodeJS.ProcessEnv = process.env): LaunchConfig {
  const ciDir = env.RE_CI_DIR
    || fileURLToPath(new URL('../../../../RealityEngine_CI', import.meta.url));
  // The hook needs bash 4+; macOS /bin/bash is 3.2.
  const bash = env.RE_HOOK_BASH
    || ['/opt/homebrew/bin/bash', '/usr/local/bin/bash'].find(p => existsSync(p))
    || 'bash';
  return { ciDir, bash, exec: execFile as unknown as ExecFileFn };
}

/**
 * Run the hook and read its one JSON line. A hook that exits non-zero still
 * prints `{"ok": false, "error": ...}` with --json; anything else is reported
 * with the tail of its stderr.
 */
export function runHook(config: LaunchConfig, args: string[], timeoutMs: number): Promise<HookResult> {
  const hook = `${config.ciDir}/scripts/engine-instance.sh`;
  if (!existsSync(hook)) {
    return Promise.resolve({ ok: false, error: `CI's launch hook is not at ${hook}; set RE_CI_DIR to the RealityEngine_CI checkout` });
  }
  return new Promise(resolve => {
    config.exec(config.bash, [hook, ...args, '--json'], { timeout: timeoutMs, env: process.env, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const last = String(stdout ?? '').trim().split('\n').pop() ?? '';
        try {
          const parsed = JSON.parse(last) as HookResult;
          if (typeof parsed.ok === 'boolean') { resolve(parsed); return; }
        } catch { /* fall through */ }
        const tail = String(stderr ?? '').trim().split('\n').slice(-3).join(' | ');
        resolve({ ok: false, error: `${error?.message ?? 'the launch hook gave no result'}${tail ? `: ${tail}` : ''}` });
      });
  });
}

export const addInstance = (config: LaunchConfig, runtime: LoadableRuntime) =>
  runHook(config, ['add', runtime], 15 * 60_000);

export const removeInstance = (config: LaunchConfig, id: string) =>
  runHook(config, ['remove', id], 2 * 60_000);
