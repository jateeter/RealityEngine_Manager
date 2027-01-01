import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LadybirdSession } from './driver';

/**
 * The driver's own resource handling, against a stand-in driver
 * (fake-driver.mjs), so it runs with or without Ladybird installed (Codex
 * review of #503): a failed start leaves no process or profile behind, and an
 * unresponsive driver cannot hang a poll or teardown.
 */
const FAKE = fileURLToPath(new URL('./fake-driver.mjs', import.meta.url));

function fakeDriver(dir: string): string {
  // A real executable path, as LadybirdSession.start spawns it directly.
  const exe = path.join(dir, 'ladybird-driver');
  fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  return exe;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test.describe('Ladybird driver lifecycle (fake driver)', () => {
  let dir: string;
  let record: string;
  test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 're-lb-fake-'));
    record = path.join(dir, 'record.json');
    process.env.FAKE_LB_RECORD = record;
    delete process.env.LADYBIRD_CA;
  });
  test.afterEach(() => {
    delete process.env.FAKE_LB_MODE;
    delete process.env.FAKE_LB_RECORD;
    delete process.env.LADYBIRD_CA;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const recorded = () => JSON.parse(fs.readFileSync(record, 'utf8')) as { pid: number; profile: string };

  for (const mode of ['session-500', 'session-malformed'] as const) {
    test(`a ${mode} start stops the driver and removes its profile`, async () => {
      process.env.FAKE_LB_MODE = mode;
      await expect(LadybirdSession.start(fakeDriver(dir))).rejects.toThrow(
        mode === 'session-500' ? /session not created/ : /no session id/);
      const { pid, profile } = recorded();
      expect(alive(pid), 'driver process after the failed start').toBe(false);
      expect(fs.existsSync(profile), 'profile after the failed start').toBe(false);
    });
  }

  test('a driver that never listens is stopped and its profile removed', async () => {
    process.env.FAKE_LB_MODE = 'silent';
    await expect(LadybirdSession.start(fakeDriver(dir), 1_500)).rejects.toThrow(/did not listen/);
    const { pid, profile } = recorded();
    expect(alive(pid)).toBe(false);
    expect(fs.existsSync(profile)).toBe(false);
  });

  test('an executable that cannot start fails cleanly', async () => {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('re-ladybird-')).length;
    const notExecutable = path.join(dir, 'not-executable');
    fs.writeFileSync(notExecutable, 'plain text', { mode: 0o644 });
    await expect(LadybirdSession.start(notExecutable)).rejects.toThrow(/did not start|exited/);
    const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('re-ladybird-')).length;
    expect(after).toBe(before);
  });

  test('a missing CA is refused before anything is allocated', async () => {
    process.env.LADYBIRD_CA = path.join(dir, 'no-such-ca.pem');
    await expect(LadybirdSession.start(fakeDriver(dir))).rejects.toThrow(/no unverified fallback/);
    expect(fs.existsSync(record), 'no driver was spawned').toBe(false);
  });

  test('an unresponsive driver cannot hang a poll or teardown', async () => {
    test.setTimeout(30_000);
    process.env.FAKE_LB_MODE = 'hang';
    const lb = await LadybirdSession.start(fakeDriver(dir));
    const { pid, profile } = recorded();
    const t0 = Date.now();
    await expect(lb.find('anything', 1_000)).rejects.toThrow(/no answer from ladybird-driver/);
    expect(Date.now() - t0, 'find() bounded near its own deadline').toBeLessThan(5_000);
    const t1 = Date.now();
    await lb.close();
    expect(Date.now() - t1, 'close() bounded by the teardown budget').toBeLessThan(12_000);
    expect(alive(pid)).toBe(false);
    expect(fs.existsSync(profile)).toBe(false);
  });
});
