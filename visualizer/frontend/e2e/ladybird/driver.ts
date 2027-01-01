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

  static async start(driverPath: string): Promise<LadybirdSession> {
    const port = await freePort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 're-ladybird-'));
    const args = ['--headless', '--listen-address', '127.0.0.1', '--port', String(port),
      '--profile-path', profileDir];
    const ca = ladybirdTrustedCa();
    if (ca) args.push('--certificate', ca);
    const proc = spawn(driverPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    proc.stdout?.on('data', (d) => { output += d; });
    proc.stderr?.on('data', (d) => { output += d; });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`ladybird-driver exited ${proc.exitCode}: ${output.slice(-500)}`);
      if (/Listening on/.test(output)) break;
      if (Date.now() > deadline) { proc.kill(); throw new Error(`ladybird-driver did not listen: ${output.slice(-500)}`); }
      await sleep(100);
    }
    const created = await LadybirdSession.call(base, 'POST', '/session', { capabilities: {} }) as {
      sessionId: string; capabilities?: { browserVersion?: string };
    };
    return new LadybirdSession(base, created.sessionId, proc, profileDir,
      created.capabilities?.browserVersion ?? 'unknown', () => output);
  }

  private static async call(base: string, method: string, route: string, body?: unknown): Promise<unknown> {
    const res = await fetch(base + route, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json() as { value: unknown };
    if (!res.ok) {
      const v = (json.value ?? {}) as { error?: string; message?: string };
      throw new WebDriverError(res.status, v.error ?? 'unknown error',
        `${method} ${route} -> ${res.status} ${v.error}: ${v.message}`);
    }
    return json.value;
  }

  private cmd(method: string, route: string, body?: unknown): Promise<unknown> {
    return LadybirdSession.call(this.base, method, `/session/${this.sessionId}${route}`, body);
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
  async findAll(testId: string, scope?: LadybirdElement): Promise<LadybirdElement[]> {
    const selector = { using: 'css selector', value: `[data-testid="${testId}"]` };
    const refs = await (scope
      ? this.cmd('POST', `/element/${scope.id}/elements`, selector)
      : this.cmd('POST', '/elements', selector)) as Array<Record<string, string>>;
    return refs.map((r) => this.element(r[ELEMENT_KEY]));
  }

  /** The first [data-testid=...] element, waiting up to timeoutMs for it to exist. */
  async find(testId: string, timeoutMs = 20_000, scope?: LadybirdElement): Promise<LadybirdElement> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.findAll(testId, scope);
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
    const b64 = await this.cmd('GET', '/screenshot') as string;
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

  async close(): Promise<void> {
    await this.cmd('DELETE', '').catch(() => undefined);
    this.proc.kill();
    fs.rmSync(this.profileDir, { recursive: true, force: true });
  }
}
