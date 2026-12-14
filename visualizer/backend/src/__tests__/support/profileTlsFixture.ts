import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { Express } from 'express';
import { serverOptions, profileGroups, PROFILE_SUITES } from '../../laneTls.js';

export async function profileTlsFixture(app: Express) {
  const dir = mkdtempSync(join(tmpdir(), 're-acs-orchestrator-tls-'));
  const file = (name: string) => join(dir, name);
  const openssl = ['/opt/homebrew/opt/openssl@3.5/bin/openssl', '/opt/homebrew/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl';
  const run = (...args: string[]) => execFileSync(openssl, args, { cwd: dir, stdio: 'pipe' });
  let server: ReturnType<typeof createServer> | undefined;
  async function close() {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
  try {
      run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes', '-sha384', '-days', '1', '-subj', '/CN=acs-fixture-ca', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca.key', '-out', 'ca.crt');
      run('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes', '-subj', '/CN=acs-fixture', '-keyout', 'leaf.key', '-out', 'leaf.csr');
      writeFileSync(file('leaf.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature\n');
      run('x509', '-req', '-sha384', '-days', '1', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', 'leaf.ext', '-out', 'leaf.crt');
    const settings = { cert: file('leaf.crt'), key: file('leaf.key'), ca: file('ca.crt') };
    const listener = createServer(serverOptions(settings, 'required'), app); server = listener;
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener has no port');
    const base = `https://127.0.0.1:${address.port}`;
    async function fetchFixture(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
      if (!url.startsWith(base + '/')) throw new Error('Fixture request outside owned listener');
      return new Promise<{ status: number; json(): Promise<unknown> }>((resolve, reject) => {
        const req = request(url, { method: options.method ?? 'GET',
          ca: readFileSync(settings.ca), cert: readFileSync(settings.cert), key: readFileSync(settings.key),
          minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: PROFILE_SUITES, ecdhCurve: profileGroups(),
          headers: { ...options.headers, ...(options.body ? { 'Content-Length': Buffer.byteLength(options.body) } : {}) },
        }, response => {
          const socket = response.socket as TLSSocket;
          if (socket.getProtocol() !== 'TLSv1.3' || !PROFILE_SUITES.split(':').includes(socket.getCipher().name)) {
            response.destroy(new Error('Fixture negotiated outside profile')); reject(new Error('Fixture negotiated outside profile')); return;
          }
          let raw = ''; response.setEncoding('utf8');
          response.on('data', (chunk: string) => { raw += chunk; });
          response.on('error', reject);
          response.on('end', () => resolve({ status: response.statusCode ?? 0, json: async () => JSON.parse(raw) as unknown }));
        });
        req.on('error', reject); req.setTimeout(4000, () => req.destroy(new Error('Fixture request timed out'))); req.end(options.body);
      });
    }
    return { base, fetch: fetchFixture, close };
  } catch (error) { await close(); throw error; }
}
