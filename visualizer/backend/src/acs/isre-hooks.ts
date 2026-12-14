import { sha256Jcs, type KlineHeaderRef } from './crypto.js';

export interface AcsIsreMapping {
  isreKind: string;
  target: string;
  gov02WorkOrder?: string;
  frameId?: string;
  dispatchLineage?: {
    parentDispatchId?: string;
    childDispatchId?: string;
    subagentId?: string;
  };
  sourceVerification?: {
    verified: boolean;
    resultDigest: string;
  };
  details: Record<string, unknown>;
}

function asObj(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * Map OWASP ACS v0.1.5 Core + MCP hooks onto RealityEngine ISRE / Lifecycle /
 * Sources / Dispatch / A2A ingress targets (CI#931).
 */
export function mapAcsHookToIsre(
  hook: string,
  params: Record<string, unknown>,
  sessionId: string,
  agentId: string,
): AcsIsreMapping {
  const payload = asObj(params['payload']);
  const metadata = asObj(params['metadata']);
  const frameId =
    strOrUndef(payload['assetId']) ??
    strOrUndef(payload['frame_id']) ??
    strOrUndef(payload['frameId']) ??
    strOrUndef(metadata['frame_id']);

  switch (hook) {
    case 'steps/toolCallRequest': {
      const toolName = strOrUndef(payload['toolName']) ?? strOrUndef(payload['tool']) ?? 'unknown';
      const argsDigest = sha256Jcs(payload['arguments'] ?? payload['args'] ?? payload);
      return {
        isreKind: 'lifecycle_entry_gate',
        target: 'lifecycle',
        ...(frameId ? { frameId } : {}),
        details: { sessionId, agentId, toolName, argsDigest },
      };
    }

    case 'steps/toolCallResult': {
      const toolName = strOrUndef(payload['toolName']) ?? strOrUndef(payload['tool']) ?? 'unknown';
      const resultDigest = sha256Jcs(payload['result'] ?? payload['output'] ?? payload);
      const verified = payload['verified'] !== false && payload['signatureValid'] !== false;
      return {
        isreKind: 'source_verify_fold',
        target: 'sources',
        ...(frameId ? { frameId } : {}),
        sourceVerification: { verified, resultDigest },
        details: { sessionId, agentId, toolName, verified, resultDigest },
      };
    }

    case 'steps/agentTrigger': {
      const triggerKind =
        strOrUndef(payload['trigger_kind']) ?? strOrUndef(payload['kind']) ?? 'trigger';
      if (triggerKind === 'a2a_inbound') {
        return {
          isreKind: 'a2a_ingress',
          target: 'a2a_ingress',
          ...(frameId ? { frameId } : {}),
          details: {
            sessionId,
            agentId,
            triggerKind,
            senderAgent: strOrUndef(payload['sender_agent']) ?? strOrUndef(payload['from']),
          },
        };
      }
      return {
        isreKind: 'agent_trigger',
        target: 'isre_store',
        ...(frameId ? { frameId } : {}),
        details: { sessionId, agentId, triggerKind },
      };
    }

    case 'steps/sessionStart':
    case 'steps/sessionEnd': {
      const gov02WorkOrder =
        strOrUndef(payload['work_order']) ??
        strOrUndef(payload['workOrder']) ??
        strOrUndef(payload['intent']) ??
        `gov02:${sessionId}`;
      return {
        isreKind: hook === 'steps/sessionStart' ? 'frame_open' : 'frame_seal',
        target: 'lifecycle',
        gov02WorkOrder,
        ...(frameId ? { frameId } : {}),
        details: { sessionId, agentId, gov02WorkOrder },
      };
    }

    case 'steps/subagentStart':
    case 'steps/subagentStop': {
      const dispatchLineage = {
        ...(strOrUndef(payload['parent_dispatch_id']) ?? strOrUndef(payload['parentDispatchId'])
          ? {
              parentDispatchId:
                strOrUndef(payload['parent_dispatch_id']) ?? strOrUndef(payload['parentDispatchId']),
            }
          : {}),
        ...(strOrUndef(payload['child_dispatch_id']) ?? strOrUndef(payload['childDispatchId'])
          ? {
              childDispatchId:
                strOrUndef(payload['child_dispatch_id']) ?? strOrUndef(payload['childDispatchId']),
            }
          : {}),
        ...(strOrUndef(payload['subagent_id']) ?? strOrUndef(payload['subagentId'])
          ? {
              subagentId:
                strOrUndef(payload['subagent_id']) ?? strOrUndef(payload['subagentId']),
            }
          : {}),
      };
      return {
        isreKind:
          hook === 'steps/subagentStart' ? 'dispatch_lineage_start' : 'dispatch_lineage_stop',
        target: 'dispatch_ledger',
        ...(frameId ? { frameId } : {}),
        dispatchLineage,
        details: { sessionId, agentId, ...dispatchLineage },
      };
    }

    case 'steps/userMessage':
    case 'steps/agentResponse': {
      const contentDigest = sha256Jcs(payload['content'] ?? payload['text'] ?? payload);
      return {
        isreKind: hook === 'steps/userMessage' ? 'user_message' : 'agent_response',
        target: 'isre_store',
        ...(frameId ? { frameId } : {}),
        details: { sessionId, agentId, contentDigest },
      };
    }

    default: {
      if (hook.startsWith('protocols/MCP/')) {
        return {
          isreKind: 'mcp_wrapped',
          target: 'mcp_admission',
          ...(frameId ? { frameId } : {}),
          details: {
            sessionId,
            agentId,
            mcpMethod: hook.slice('protocols/MCP/'.length),
            toolName: strOrUndef(payload['toolName']) ?? strOrUndef(payload['name']),
            resourceUri: strOrUndef(payload['uri']),
          },
        };
      }
      return {
        isreKind: 'acs_lifecycle',
        target: 'isre_store',
        ...(frameId ? { frameId } : {}),
        details: { sessionId, agentId, hook },
      };
    }
  }
}

/**
 * Resolve caller-supplied K-line header linkage or mint a deterministic reference
 * linking the ContextEntry back to the session's K-line ledger (CI#930).
 */
export function extractKlineRef(
  params: Record<string, unknown>,
  sessionId: string,
  requestHash: string,
  guardianId: string,
): KlineHeaderRef {
  const meta = asObj(params['metadata']);
  const payload = asObj(params['payload']);
  const raw = asObj(meta['kline_ref'] ?? payload['klineRef']);
  const klineId = strOrUndef(raw['klineId']) ?? strOrUndef(raw['kline_id']) ?? `kline:${sessionId}`;
  const windowId = strOrUndef(raw['windowId']) ?? strOrUndef(raw['window_id']);
  const headerHash =
    strOrUndef(raw['headerHash']) ??
    strOrUndef(raw['header_hash']) ??
    sha256Jcs({ sessionId, requestHash, guardianId });
  const instanceUuid =
    strOrUndef(raw['instanceUuid']) ?? strOrUndef(raw['instance_uuid']) ?? guardianId;
  return {
    klineId,
    ...(windowId ? { windowId } : {}),
    headerHash,
    instanceUuid,
  };
}
