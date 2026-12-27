// GOV07 on the wire (RealityEngine_Manager#473): an ACS ask's approver is the
// lane CA-verified client certificate's `urn:re:approver:<name>` SAN, never the
// request body. A throwaway PKI from the openssl CLI, the ACS routes on an
// https server in the Manager backend's 'optional' client-certificate mode.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as https from 'https';
import * as http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import * as lane from '../laneTls.js';
import { mountAcsGuardian } from '../acs/http.js';
import { AcsGuardianEndpoint, ACS_VERSION } from '../acs/endpoint.js';
import { approverNamesFromSan } from '../acs/approver.js';

const openssl = ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl';
const dir = mkdtempSync(join(tmpdir(), 're-mgr-approver-'));
const f = (n: string) => join(dir, n);
const sh = (cmd: string) => execSync(cmd, { cwd: dir, stdio: 'pipe' });
const now = 1_765_070_600_000;
const masterKey = Buffer.alloc(32, 7);

function makePki(): void {
  writeFileSync(f('server.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\n');
  const client = (sans: string) => `extendedKeyUsage=clientAuth\nkeyUsage=critical,digitalSignature\n${sans ? `subjectAltName=${sans}\n` : ''}`;
  writeFileSync(f('alice.ext'), client('URI:urn:re:approver:alice'));
  writeFileSync(f('prep.ext'), client('URI:urn:re:approver:prep-1'));
  writeFileSync(f('harness.ext'), client(''));
  writeFileSync(f('two.ext'), client('URI:urn:re:approver:alice,URI:urn:re:approver:bob'));
  for (const ca of ['ca', 'rogue-ca'])
    sh(`${openssl} req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -sha384 -days 2 -subj /CN=${ca} -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -keyout ${ca}.key -out ${ca}.crt`);
  for (const [name, issuer, ext] of [
    ['server', 'ca', 'server.ext'], ['alice', 'ca', 'alice.ext'], ['prep', 'ca', 'prep.ext'],
    ['harness', 'ca', 'harness.ext'], ['two', 'ca', 'two.ext'], ['rogue', 'rogue-ca', 'alice.ext'],
  ]) {
    sh(`${openssl} req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -subj /O=RealityEngine/CN=${name} -keyout ${name}.key -out ${name}.csr`);
    sh(`${openssl} x509 -req -sha384 -days 2 -in ${name}.csr -CA ${issuer}.crt -CAkey ${issuer}.key -CAcreateserial -extfile ${ext} -out ${name}.crt`);
    writeFileSync(f(`${name}.chain`), Buffer.concat([readFileSync(f(`${name}.crt`)), readFileSync(f(`${issuer}.crt`))]));
  }
}

let endpoint: AcsGuardianEndpoint;
let server: https.Server;
let plain: http.Server;
let port = 0;
let plainPort = 0;
let seq = 0;

/** A fresh pending ask, prepared by agent `prep-1`. */
async function newAsk(): Promise<string> {
  const session = `s-${++seq}`;
  await endpoint.handleRpc({
    jsonrpc: '2.0', id: 'hello', method: 'handshake/hello',
    params: { acs_version: ACS_VERSION, session_id: session, agent_id: 'prep-1' },
  });
  await endpoint.handleRpc({
    jsonrpc: '2.0', id: 'call', method: 'protocols/MCP/tools/call',
    params: {
      acs_version: ACS_VERSION, request_id: `r-${seq}`, timestamp: now,
      metadata: { session_id: session, agent_id: 'prep-1' },
      payload: { name: 're.frame_write_document', arguments: {} },
    },
  });
  const pending = endpoint.listAsks('pending').asks;
  return pending[pending.length - 1].askId;
}

function post(path: string, body: unknown, who?: string, toPort = port): Promise<{ status: number; body: Record<string, unknown> }> {
  const data = JSON.stringify(body);
  const tlsOpts = toPort === port
    ? { ca: readFileSync(f('ca.crt')), servername: 'localhost', ...(who ? { cert: readFileSync(f(`${who}.chain`)), key: readFileSync(f(`${who}.key`)) } : {}) }
    : {};
  const mod = toPort === port ? https : http;
  return new Promise((resolve) => {
    const req = (mod.request as typeof https.request)({
      host: '127.0.0.1', port: toPort, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      ...tlsOpts,
    }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out ? JSON.parse(out) : {} }));
    });
    req.on('error', (e) => resolve({ status: -1, body: { error: e.message } }));
    req.end(data);
  });
}

beforeAll(async () => {
  makePki();
  endpoint = new AcsGuardianEndpoint({
    masterKey, now: () => now,
    evaluator: () => ({ disposition: 'ask', reason: 'mutating tool', preparer: 'prep-1' }),
  });
  const app = express();
  app.use(express.json());
  mountAcsGuardian(app, { endpoint });
  server = https.createServer(lane.serverOptions({ cert: f('server.chain'), key: f('server.key'), ca: f('ca.crt') }, 'optional'), app);
  lane.refuseUntrustedPresented(server);
  plain = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  plainPort = (plain.address() as AddressInfo).port;
});

afterAll(() => {
  server?.close();
  plain?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('approverNamesFromSan', () => {
  it('reads only urn:re:approver: URIs with a valid name', () => {
    expect(approverNamesFromSan('URI:urn:re:approver:alice, DNS:localhost')).toEqual(['alice']);
    expect(approverNamesFromSan('URI:urn:uuid:019b5a4e-0000-7000-8000-00000000c929')).toEqual([]);
    expect(approverNamesFromSan('URI:urn:re:approver:')).toEqual([]);
    expect(approverNamesFromSan('URI:urn:re:approver:a b')).toEqual([]);
    expect(approverNamesFromSan(undefined)).toEqual([]);
  });
});

describe('POST /api/acs/asks/:id takes the approver from the client certificate (#473)', () => {
  it('an approver certificate approves, and the record names its approver', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve' }, 'alice');
    expect(r.status).toBe(200);
    expect((r.body['ask'] as Record<string, unknown>)['approver']).toBe('alice');
    expect((await post(`/api/acs/asks/${id}`, { decision: 'deny' }, 'alice')).status).toBe(409);
  });

  it('no client certificate: 401, and the ask stays pending', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve', approver: 'alice' });
    expect(r.status).toBe(401);
    expect(endpoint.listAsks('pending').asks.map((a) => a.askId)).toContain(id);
  });

  it('a lane certificate without an approver SAN (harness, service): 403', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve', approver: 'alice' }, 'harness');
    expect(r.status).toBe(403);
    expect(String(r.body['error'])).toMatch(/not an approver certificate/);
  });

  it('a certificate naming two approvers: 403', async () => {
    const id = await newAsk();
    expect((await post(`/api/acs/asks/${id}`, { decision: 'approve' }, 'two')).status).toBe(403);
  });

  it('a body naming someone other than the certificate: 403', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve', approver: 'bob' }, 'alice');
    expect(r.status).toBe(403);
    expect(String(r.body['error'])).toMatch(/taken from the client certificate/);
  });

  it('the preparer\'s own approver certificate: 403 (GOV07)', async () => {
    const id = await newAsk();
    expect((await post(`/api/acs/asks/${id}`, { decision: 'approve' }, 'prep')).status).toBe(403);
  });

  it('a certificate from another CA is refused at the connection', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve' }, 'rogue');
    expect(r.status).toBe(-1);
    expect(endpoint.listAsks('pending').asks.map((a) => a.askId)).toContain(id);
  });

  it('over plaintext no one can approve: 401', async () => {
    const id = await newAsk();
    const r = await post(`/api/acs/asks/${id}`, { decision: 'approve', approver: 'alice' }, undefined, plainPort);
    expect(r.status).toBe(401);
    expect(String(r.body['error'])).toMatch(/not TLS/);
  });

  it('a client without a certificate still reaches the other routes on the optional port', async () => {
    const r = await post('/api/acs', { jsonrpc: '2.0', id: 1, method: 'nope', params: {} });
    expect(r.status).toBe(200);
  });
});
