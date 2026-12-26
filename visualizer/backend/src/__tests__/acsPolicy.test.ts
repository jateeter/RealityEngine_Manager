import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveAcsSessionKey, verifyAcsEnvelope } from '../acs/crypto.js';
import { ACS_SUPPORTED_HOOKS, ACS_VERSION } from '../acs/endpoint.js';
import { acsPolicyFromEnv, guardianEndpointFor } from '../acs/http.js';
import { validateGuardianPolicy, type GuardianPolicy } from '../acs/policy.js';
import { sha256Jcs } from '../acs/crypto.js';

// The shape RealityEngine_CI's scripts/acs-mcp-policy.py generates from the
// MCP manifest (config/acs-mcp-policy.json), cut down to two tools a side.
const AUTH = { field: 'caller.agentId', op: 'exists' };
const MCP_POLICY = {
  policyVersion: 're-a2a-policy-v0.1',
  default: { disposition: 'deny', reason: 'no-rule' },
  rules: [
    { id: 'mcp-initialize', hook: 'protocols/MCP/initialize', when: AUTH, then: { disposition: 'allow', reason: 'session' } },
    { id: 'mcp-initialized', hook: 'protocols/MCP/notifications/initialized', when: AUTH, then: { disposition: 'allow', reason: 'session' } },
    { id: 'mcp-tools-list', hook: 'protocols/MCP/tools/list', when: AUTH, then: { disposition: 'allow', reason: 'discovery' } },
    { id: 'mcp-resources-read-realityengine', hook: 'protocols/MCP/resources/read',
      when: { field: 'request.uri', op: 'prefix', value: 'realityengine://' }, then: { disposition: 'allow', reason: 'own resources' } },
    { id: 'mcp-read-tools', hook: 'protocols/MCP/tools/call',
      when: { field: 'request.name', op: 'in', value: ['re.list_machines', 're.read_state'] }, then: { disposition: 'allow', reason: 'read-only tool' } },
    { id: 'mcp-mutating-tools', hook: 'protocols/MCP/tools/call',
      when: { field: 'request.name', op: 'in', value: ['integrations.completion', 're.perceive'] },
      then: { disposition: 'ask', reason: 'mutating tool: a distinct approver decides' } },
  ],
};
const policy: GuardianPolicy = { document: MCP_POLICY, digest: sha256Jcs(MCP_POLICY) };
const masterKey = Buffer.from('fedcba9876543210'.repeat(4), 'hex');

async function decide(method: string, payload: Record<string, unknown>, session = 'sess-pol') {
  const ep = guardianEndpointFor(policy, { masterKey });
  await ep.handleRpc({
    jsonrpc: '2.0', id: 'h', method: 'handshake/hello',
    params: { acs_version: ACS_VERSION, session_id: session, agent_id: 'agent-pol' },
  });
  const reply = await ep.handleRpc({
    jsonrpc: '2.0', id: 'r', method,
    params: {
      acs_version: ACS_VERSION, request_id: `req-${Math.random()}`, timestamp: Date.now(),
      metadata: { session_id: session, agent_id: 'agent-pol' }, payload,
    },
  });
  return { reply, result: (reply['result'] ?? {}) as Record<string, unknown>, ep };
}

describe('the Guardian per-call policy (RealityEngine_CI#1175)', () => {
  it('validates the generated shape against the hooks the Guardian decides', () => {
    expect(validateGuardianPolicy(MCP_POLICY, ACS_SUPPORTED_HOOKS)).toEqual([]);
  });

  it('refuses a document without default, an unknown hook, modify, or a forbidden field', () => {
    expect(validateGuardianPolicy({ policyVersion: 're-a2a-policy-v0.1', rules: [] }, ACS_SUPPORTED_HOOKS))
      .toContain("missing mandatory 'default' block");
    const bad = (rule: Record<string, unknown>) => validateGuardianPolicy(
      { ...MCP_POLICY, rules: [rule] }, ACS_SUPPORTED_HOOKS).join(' ');
    expect(bad({ hook: 'protocols/MCP/nope', when: AUTH, then: { disposition: 'allow' } })).toMatch(/unknown hook/);
    expect(bad({ hook: 'protocols/MCP/tools/call', when: AUTH, then: { disposition: 'modify' } })).toMatch(/may name/);
    expect(bad({ hook: 'protocols/MCP/tools/call', when: { field: 'sla.x', op: 'exists' }, then: { disposition: 'allow' } }))
      .toMatch(/forbidden policy field/);
  });

  it('allows the session and discovery hooks and a read-only tool', async () => {
    for (const [method, payload] of [
      ['protocols/MCP/initialize', {}],
      ['protocols/MCP/notifications/initialized', {}],
      ['protocols/MCP/tools/list', {}],
      ['protocols/MCP/tools/call', { name: 're.list_machines', arguments: {} }],
      ['protocols/MCP/resources/read', { uri: 'realityengine://instances' }],
    ] as const) {
      const { result } = await decide(method, payload);
      expect(result['disposition'], method).toBe('allow');
    }
  });

  it('asks for a mutating tool and denies an unknown tool, a foreign resource and prompts', async () => {
    expect((await decide('protocols/MCP/tools/call', { name: 'integrations.completion', arguments: {} })).result['disposition'])
      .toBe('ask');
    for (const [method, payload] of [
      ['protocols/MCP/tools/call', { name: 'shell.exec', arguments: {} }],
      ['protocols/MCP/tools/call', {}],
      ['protocols/MCP/resources/read', { uri: 'file:///etc/passwd' }],
      ['protocols/MCP/prompts/get', { name: 'x' }],
    ] as const) {
      const { result } = await decide(method, payload);
      expect(result['disposition'], `${method} ${JSON.stringify(payload)}`).toBe('deny');
    }
  });

  it('signs every decision with the session key and names the policy digest', async () => {
    const { reply } = await decide('protocols/MCP/tools/call', { name: 're.read_state' }, 'sess-sig');
    expect(verifyAcsEnvelope(deriveAcsSessionKey(masterKey, 'sess-sig'), reply)).toBe(true);
    expect(JSON.stringify(reply)).toContain(policy.digest);
  });

  it('reads RE_ACS_POLICY_PATH; a policy that does not load refuses startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acs-pol-'));
    try {
      expect(acsPolicyFromEnv({})).toBeNull();
      writeFileSync(join(dir, 'ok.json'), JSON.stringify(MCP_POLICY));
      const ok = acsPolicyFromEnv({ RE_ACS_POLICY_PATH: join(dir, 'ok.json') });
      expect(ok && 'digest' in ok ? ok.digest : '').toBe(policy.digest);
      writeFileSync(join(dir, 'bad.json'), JSON.stringify({ policyVersion: 'nope' }));
      const bad = acsPolicyFromEnv({ RE_ACS_POLICY_PATH: join(dir, 'bad.json') });
      expect(bad && 'error' in bad).toBe(true);
      expect(guardianEndpointFor(bad).isReady()).toBe(false);
      const missing = acsPolicyFromEnv({ RE_ACS_POLICY_PATH: join(dir, 'absent.json') });
      expect(guardianEndpointFor(missing).isReady()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
