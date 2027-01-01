import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Ladybird as the fourth e2e browser, beside Chromium, Firefox and WebKit.
 *
 * Playwright drives only its own builds of those three engines, so Ladybird
 * is driven through the W3C WebDriver server the browser ships,
 * `ladybird-driver`, with no dependency added: the protocol is plain JSON over
 * HTTP and Node's fetch speaks it. Playwright stays the runner, reporter and
 * `expect`; only the browser changes.
 *
 * The binary comes from LADYBIRD_DRIVER, else the macOS app bundle, else
 * `ladybird-driver` on PATH. When none is found the ladybird project's tests
 * are *skipped* with that reason, which Playwright reports as skipped, never
 * as passed.
 *
 * TLS. Ladybird refuses the `acceptInsecureCerts` capability, so nothing is
 * accepted unverified: the driver is started with `--certificate` naming the
 * CA to trust. On the lane (RE_TLS=on) that is RE_HARNESS_TLS_CA, the CA that
 * issued the frontend's certificate; off the lane LADYBIRD_CA names it. The
 * browser reaches only the Visualizer frontend, which serves server TLS, so no
 * client certificate is presented (the engines' mTLS is the backend's
 * business, as it is for the other three browsers).
 */

const MAC_APP_DRIVER = '/Applications/Ladybird.app/Contents/MacOS/ladybird-driver';

/** The W3C WebDriver element reference key. */
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

export function ladybirdDriverPath(): string | null {
  const env = process.env.LADYBIRD_DRIVER;
  if (env) return fs.existsSync(env) ? env : null;
  if (fs.existsSync(MAC_APP_DRIVER)) return MAC_APP_DRIVER;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'ladybird-driver');
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** The CA the browser must trust for the frontend's https origin, if any. */
export function ladybirdTrustedCa(): string | null {
  const ca = process.env.LADYBIRD_CA
    ?? ((process.env.RE_TLS ?? 'off') === 'on' ? process.env.RE_HARNESS_TLS_CA : undefined);
  if (!ca) return null;
  if (!fs.existsSync(ca)) throw new Error(`Ladybird CA ${ca} is not a file; there is no unverified fallback.`);
  return ca;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === 'object' ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Every WebDriver command has a deadline, so a driver that accepts a
 * connection and never answers cannot hang a poll past its own deadline or
 * keep teardown from killing the process (Codex review of #503).
 */
export const COMMAND_TIMEOUT_MS = 30_000;
/** Teardown's budget: DELETE /session, then TERM and the wait for exit, then KILL. */
export const TEARDOWN_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 15_000;

/** Stop the driver (TERM, then KILL if it outlives the budget) and wait for it to exit. */
async function terminate(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return;
  const exited = new Promise<void>((r) => proc.once('exit', () => r()));
  proc.kill('SIGTERM');
  const inTime = await Promise.race([exited.then(() => true), sleep(TEARDOWN_TIMEOUT_MS).then(() => false)]);
  if (!inTime) {
    proc.kill('SIGKILL');
    await Promise.race([exited, sleep(TEARDOWN_TIMEOUT_MS)]);
  }
}

export class WebDriverError extends Error {
  constructor(readonly status: number, readonly error: string, message: string) {
    super(message);
  }
}

export interface LadybirdElement {
  readonly id: string;
  click(): Promise<void>;
  attribute(name: string): Promise<string | null>;
  /** Rendered text, as WebDriver defines it: CSS text-transform applies. */
  text(): Promise<string>;
  /** DOM textContent, which is what Playwright's toHaveText compares. */
  textContent(): Promise<string>;
  /** Laid out with a non-zero box and not visibility:hidden. */
  visible(): Promise<boolean>;
  find(testId: string, timeoutMs?: number): Promise<LadybirdElement>;
}

/** One WebDriver session on a private ladybird-driver process and profile. */
export class LadybirdSession {
  private constructor(
    private readonly base: string,
    private readonly sessionId: string,
    private readonly proc: ChildProcess,
    private readonly profileDir: string,
    readonly browserVersion: string,
    readonly log: () => string,
  ) {}

  /**
   * Launch a private driver and open a session. Until the session is returned
   * this owns the process and the profile: any failure (spawn error, exit,
   * no "Listening on", a refused or malformed session) stops the process,
   * waits for it and removes the profile before the error propagates, because
   * the fixture's finally never sees a session that was not returned.
   */
  static async start(driverPath: string, readyTimeoutMs = READY_TIMEOUT_MS): Promise<LadybirdSession> {
    const ca = ladybirdTrustedCa(); // may throw: nothing allocated yet
    const port = await freePort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 're-ladybird-'));
    let proc: ChildProcess | undefined;
    let output = '';
    try {
      const args = ['--headless', '--listen-address', '127.0.0.1', '--port', String(port),
        '--profile-path', profileDir];
      if (ca) args.push('--certificate', ca);
      proc = spawn(driverPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let spawnError: Error | null = null;
      proc.once('error', (err) => { spawnError = err; });
      proc.stdout?.on('data', (d) => { output += d; });
      proc.stderr?.on('data', (d) => { output += d; });
      const base = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + readyTimeoutMs;
      for (;;) {
        if (spawnError) throw new Error(`ladybird-driver did not start: ${(spawnError as Error).message}`);
        if (proc.exitCode !== null || proc.signalCode !== null) {
          throw new Error(`ladybird-driver exited ${proc.exitCode ?? proc.signalCode}: ${output.slice(-500)}`);
        }
        if (/Listening on/.test(output)) break;
        if (Date.now() > deadline) throw new Error(`ladybird-driver did not listen: ${output.slice(-500)}`);
        await sleep(100);
      }
      const created = await LadybirdSession.call(base, 'POST', '/session', { capabilities: {} }) as {
        sessionId?: unknown; capabilities?: { browserVersion?: string };
      } | null;
      if (!created || typeof created.sessionId !== 'string' || !created.sessionId) {
        throw new Error(`ladybird-driver returned no session id: ${JSON.stringify(created)?.slice(0, 200)}`);
      }
      const running = proc;
      return new LadybirdSession(base, created.sessionId, running, profileDir,
        created.capabilities?.browserVersion ?? 'unknown', () => output);
    } catch (err) {
      if (proc) await terminate(proc);
      fs.rmSync(profileDir, { recursive: true, force: true });
      throw err;
    }
  }

  private static async call(
    base: string, method: string, route: string, body?: unknown, timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<unknown> {
    let res: Response;
    let json: { value: unknown };
    try {
      res = await fetch(base + route, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      json = await res.json() as { value: unknown };
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError') throw new Error(`${method} ${route}: no answer from ladybird-driver in ${timeoutMs} ms`);
      throw new Error(`${method} ${route}: ${e.message}`);
    }
    if (!res.ok) {
      const v = (json.value ?? {}) as { error?: string; message?: string };
      throw new WebDriverError(res.status, v.error ?? 'unknown error',
        `${method} ${route} -> ${res.status} ${v.error}: ${v.message}`);
    }
    return json.value;
  }

  private cmd(method: string, route: string, body?: unknown, timeoutMs = COMMAND_TIMEOUT_MS): Promise<unknown> {
    return LadybirdSession.call(this.base, method, `/session/${this.sessionId}${route}`, body, timeoutMs);
  }

  /** What is left of a poll's deadline, as one command's budget (at least 1 s). */
  private static budget(deadline: number): number {
    return Math.min(COMMAND_TIMEOUT_MS, Math.max(1_000, deadline - Date.now()));
  }

  async goto(url: string): Promise<void> {
    await this.cmd('POST', '/url', { url });
  }

  title(): Promise<string> {
    return this.cmd('GET', '/title') as Promise<string>;
  }

  script<T>(source: string, args: unknown[] = []): Promise<T> {
    return this.cmd('POST', '/execute/sync', { script: source, args }) as Promise<T>;
  }

  /** Elements matching [data-testid=...] under `scope` (the document when omitted). */
  async findAll(testId: string, scope?: LadybirdElement, timeoutMs = COMMAND_TIMEOUT_MS): Promise<LadybirdElement[]> {
    const selector = { using: 'css selector', value: `[data-testid="${testId}"]` };
    const refs = await (scope
      ? this.cmd('POST', `/element/${scope.id}/elements`, selector, timeoutMs)
      : this.cmd('POST', '/elements', selector, timeoutMs)) as Array<Record<string, string>>;
    return refs.map((r) => this.element(r[ELEMENT_KEY]));
  }

  /** The first [data-testid=...] element, waiting up to timeoutMs for it to exist. */
  async find(testId: string, timeoutMs = 20_000, scope?: LadybirdElement): Promise<LadybirdElement> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.findAll(testId, scope, LadybirdSession.budget(deadline));
      if (found.length) return found[0];
      if (Date.now() > deadline) {
        throw new Error(`Ladybird: no element [data-testid="${testId}"] after ${timeoutMs} ms`);
      }
      await sleep(250);
    }
  }

  /** Poll `probe` until it returns true, or fail with `what`. */
  async waitFor(what: string, probe: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await probe().catch(() => false)) return;
      if (Date.now() > deadline) throw new Error(`Ladybird: timed out after ${timeoutMs} ms waiting for ${what}`);
      await sleep(250);
    }
  }

  async screenshot(file: string): Promise<void> {
    const b64 = await this.cmd('GET', '/screenshot', undefined, 10_000) as string;
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  }

  private element(id: string): LadybirdElement {
    const session = this;
    return {
      id,
      async click() { await session.cmd('POST', `/element/${id}/click`, {}); },
      async attribute(name: string) {
        return await session.cmd('GET', `/element/${id}/attribute/${encodeURIComponent(name)}`) as string | null;
      },
      async text() { return await session.cmd('GET', `/element/${id}/text`) as string; },
      async textContent() {
        return session.script<string>('return arguments[0].textContent ?? "";', [{ [ELEMENT_KEY]: id }]);
      },
      // Element Displayedness is an optional WebDriver extension that
      // ladybird-driver does not implement ("unknown command"), so visibility
      // is read from layout instead.
      async visible() {
        return session.script<boolean>(
          'const e = arguments[0]; const r = e.getBoundingClientRect();'
          + ' return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden";',
          [{ [ELEMENT_KEY]: id }],
        );
      },
      find(testId: string, timeoutMs?: number) { return session.find(testId, timeoutMs, this); },
    };
  }

  /** End the session if the driver answers in time; the process and profile go regardless. */
  async close(): Promise<void> {
    try {
      await this.cmd('DELETE', '', undefined, TEARDOWN_TIMEOUT_MS).catch(() => undefined);
    } finally {
      await terminate(this.proc);
      fs.rmSync(this.profileDir, { recursive: true, force: true });
    }
  }
}
