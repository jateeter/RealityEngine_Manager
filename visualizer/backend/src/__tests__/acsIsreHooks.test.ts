import { describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import {
  AcsAuditChain,
  GENESIS_PREV_HASH,
  deriveAcsSessionKey,
  verifyAcsEnvelope,
} from '../acs/crypto.js';
import { ACS_VERSION, AcsGuardianEndpoint } from '../acs/endpoint.js';
import { mountAcsGuardian } from '../acs/http.js';

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const srv: Server = createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

describe('ACS ContextEntry K-line chain & ISRE hook mappings (CI#930, CI#931)', () => {
  const masterKey = Buffer.alloc(32, 0x42);

  it('publishes genesis chain_hash in ServerHello and maps all CI#931 hooks + K-line refs', async () => {
    const now = 1_700_000_000_000;
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => now, guardianId: 'acs-guardian-test' });
    const sessKey = deriveAcsSessionKey(masterKey, 'sess-isre-1');

    const hello = await ep.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-isre-1', agent_id: 'agent-1' },
    });
    expect(verifyAcsEnvelope(sessKey, hello)).toBe(true);
    expect((hello['result'] as Record<string, unknown>)['server_hello']).toMatchObject({
      chain_hash: GENESIS_PREV_HASH,
    });

    const cases: Array<{
      hook: string;
      payload: Record<string, unknown>;
      expectedKind: string;
      expectedTarget: string;
      expectedDisposition: string;
    }> = [
      {
        hook: 'steps/sessionStart',
        payload: { work_order: 'GOV02-WO-1', assetId: 'frame-alpha' },
        expectedKind: 'frame_open',
        expectedTarget: 'lifecycle',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/toolCallRequest',
        payload: { toolName: 're.frame_read_document', assetId: 'frame-alpha' },
        expectedKind: 'lifecycle_entry_gate',
        expectedTarget: 'lifecycle',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/toolCallResult',
        payload: { toolName: 're.frame_read_document', result: { ok: true }, verified: true },
        expectedKind: 'source_verify_fold',
        expectedTarget: 'sources',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/toolCallResult',
        payload: { toolName: 're.frame_read_document', result: { ok: true }, verified: false },
        expectedKind: 'source_verify_fold',
        expectedTarget: 'sources',
        expectedDisposition: 'deny',
      },
      {
        hook: 'steps/agentTrigger',
        payload: { trigger_kind: 'a2a_inbound', sender_agent: 'langgraph-reviewer' },
        expectedKind: 'a2a_ingress',
        expectedTarget: 'a2a_ingress',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/subagentStart',
        payload: { parent_dispatch_id: 'd-parent', child_dispatch_id: 'd-child', subagent_id: 'worker-1' },
        expectedKind: 'dispatch_lineage_start',
        expectedTarget: 'dispatch_ledger',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/subagentStop',
        payload: { parent_dispatch_id: 'd-parent', child_dispatch_id: 'd-child', subagent_id: 'worker-1' },
        expectedKind: 'dispatch_lineage_stop',
        expectedTarget: 'dispatch_ledger',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/userMessage',
        payload: { content: 'Approve invoice batch' },
        expectedKind: 'user_message',
        expectedTarget: 'isre_store',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/agentResponse',
        payload: { content: 'Submitted to GOV02 work order' },
        expectedKind: 'agent_response',
        expectedTarget: 'isre_store',
        expectedDisposition: 'allow',
      },
      {
        hook: 'steps/sessionEnd',
        payload: { work_order: 'GOV02-WO-1', assetId: 'frame-alpha' },
        expectedKind: 'frame_seal',
        expectedTarget: 'lifecycle',
        expectedDisposition: 'allow',
      },
    ];

    let seq = 0;
    for (const c of cases) {
      seq += 1;
      const res = await ep.handleRpc({
        jsonrpc: '2.0',
        id: seq + 10,
        method: c.hook,
        params: {
          acs_version: ACS_VERSION,
          request_id: `req-${seq}`,
          nonce: `nonce-${seq}`,
          timestamp: now,
          metadata: {
            session_id: 'sess-isre-1',
            agent_id: 'agent-1',
            kline_ref: { klineId: 'kline:sess-isre-1', windowId: `win-${seq}` },
          },
          payload: c.payload,
        },
      });
      expect(verifyAcsEnvelope(sessKey, res)).toBe(true);
      const r = res['result'] as Record<string, unknown>;
      expect(r['disposition']).toBe(c.expectedDisposition);
      expect(r['isre_mapping']).toMatchObject({
        isreKind: c.expectedKind,
        target: c.expectedTarget,
      });
      expect(r['kline_ref']).toMatchObject({
        klineId: 'kline:sess-isre-1',
        windowId: `win-${seq}`,
        instanceUuid: 'acs-guardian-test',
      });
      expect(typeof r['chain_hash']).toBe('string');
      expect(typeof r['request_hash']).toBe('string');
    }

    const bundle = ep.getAuditBundle('sess-isre-1');
    expect(bundle?.verified).toBe(true);
    expect(bundle?.count).toBe(cases.length);
  });

  it('detects K-line header tampering in AcsAuditChain.verify()', () => {
    const chain = new AcsAuditChain();
    const key = deriveAcsSessionKey(masterKey, 'sess-tamper');
    const entry = chain.append(key, {
      requestHash: 'a'.repeat(64),
      hook: 'steps/sessionStart',
      disposition: 'allow',
      reason: 'ok',
      policyDigest: 'b'.repeat(64),
      clock: { instance: 'inst-1', lamport: 1, step: 1 },
      klineRef: { klineId: 'kline-1', windowId: 'w-1', headerHash: 'c'.repeat(64) },
      entry: { request_id: 'r1' },
    });
    expect(chain.verify(key)).toEqual([]);
    if (entry.klineRef) entry.klineRef.klineId = 'tampered';
    const errs = chain.verify(key);
    expect(errs.some((e) => e.includes('chainHash mismatch'))).toBe(true);
    expect(errs.some((e) => e.includes('signature mismatch'))).toBe(true);
  });

  it('serves GET /api/acs/audit/:sessionId via Express router and returns 404 when unknown', async () => {
    const app = express();
    app.use(express.json());
    const ep = new AcsGuardianEndpoint({ masterKey, now: () => 1_700_000_000_000 });
    mountAcsGuardian(app, { endpoint: ep });

    await ep.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'handshake/hello',
      params: { acs_version: ACS_VERSION, session_id: 'sess-http-audit', agent_id: 'agent-1' },
    });
    await ep.handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'steps/toolCallRequest',
      params: {
        acs_version: ACS_VERSION,
        request_id: 'r-http-1',
        timestamp: 1_700_000_000_000,
        metadata: { session_id: 'sess-http-audit', agent_id: 'agent-1' },
        payload: { toolName: 're.read_state' },
      },
    });

    await withServer(app, async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/acs/audit/no-such-session`);
      expect(missing.status).toBe(404);

      const found = await fetch(`${baseUrl}/api/acs/audit/sess-http-audit`);
      expect(found.status).toBe(200);
      const foundJson = (await found.json()) as Record<string, unknown>;
      expect(foundJson).toMatchObject({
        sessionId: 'sess-http-audit',
        count: 1,
        verified: true,
      });
    });
  });
});
