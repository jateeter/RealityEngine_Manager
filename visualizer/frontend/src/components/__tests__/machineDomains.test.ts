import { describe, it, expect } from 'vitest';
import {
  portalNodeId, isPortalNode, getNodeRole, OPENCLAW_NODE_ID,
  classifyMachine, buildDomainPortals,
  a2aAgentNodeId, isA2AAgentNode, MCP_GATEWAY_NODE_ID, isMcpGatewayNode,
  isExternalInterconnectNode, isA2ADispatcherMachine, portalDisplayLabel,
  buildExternalInterconnects,
} from '../machineDomains';

describe('portalNodeId', () => {
  it('generates a stable id for a domain', () => {
    expect(portalNodeId('healthservices')).toBe('__openclaw_portal_healthservices__');
    expect(portalNodeId('agriculture')).toBe('__openclaw_portal_agriculture__');
  });

  it('ids are different per domain', () => {
    expect(portalNodeId('healthservices')).not.toBe(portalNodeId('transportation'));
  });
});

describe('isPortalNode', () => {
  it('returns true for portal node ids', () => {
    expect(isPortalNode(portalNodeId('healthservices'))).toBe(true);
    expect(isPortalNode(portalNodeId('datacenter'))).toBe(true);
  });

  it('returns false for the old global openclaw node', () => {
    expect(isPortalNode(OPENCLAW_NODE_ID)).toBe(false);
  });

  it('returns false for regular machine ids', () => {
    expect(isPortalNode('some-machine-id')).toBe(false);
    expect(isPortalNode('dc-thermal')).toBe(false);
  });
});

describe('getNodeRole', () => {
  it('returns agent-dispatcher for machines with agent-dispatcher tag', () => {
    const m = {
      name: 'Health Services Test Agent Dispatcher',
      metadata: { tags: ['agent-dispatcher', 'health-services'], function: 'Agent Dispatcher' },
    };
    expect(getNodeRole(m)).toBe('agent-dispatcher');
  });

  it('returns interconnect for machines with Interconnect in name', () => {
    const m = { name: 'Health Services Interconnect', metadata: {} };
    expect(getNodeRole(m)).toBe('interconnect');
  });

  it('returns standard for plain machines', () => {
    const m = { name: 'Thermal Monitor', metadata: {} };
    expect(getNodeRole(m)).toBe('standard');
  });
});

describe('classifyMachine', () => {
  it('classifies Health Services machines correctly', () => {
    const m = {
      name: 'Health Services Care Coordination Agent Dispatcher',
      metadata: { domain: 'Health Services - Care Coordination', tags: ['health-services'] },
    };
    expect(classifyMachine(m).domain).toBe('healthservices');
  });

  it('falls back to general for unknown machines', () => {
    const m = { name: 'Unknown Machine', metadata: {} };
    expect(classifyMachine(m).domain).toBe('general');
  });

  it('classifies energy machines by metadata.category', () => {
    const m = {
      name: 'Community Microgrid Cluster Rooftop Solar Fleet Availability Monitor',
      metadata: { category: 'energy', domain: 'New Energy - Community Microgrid Cluster' },
    };
    expect(classifyMachine(m).domain).toBe('energy');
  });

  it('classifies energy machines by ENX id prefix', () => {
    const m = { id: 'machine-enx001-rooftop-solar-fleet-availability-monitor', name: 'Rooftop Solar Fleet', metadata: {} };
    expect(classifyMachine(m).domain).toBe('energy');
  });

  it('classifies energy interconnects by microgrid keywords', () => {
    const m = {
      name: 'Energy ENX-001-010 Interconnect',
      metadata: { domain: 'New Energy - Community Microgrid Cluster' },
    };
    expect(classifyMachine(m).domain).toBe('energy');
  });
});

describe('buildDomainPortals (#488)', () => {
  it('builds PortalNodeMetadata with dispatchers, buses, semantic lanes, and ACP PS region', () => {
    const nodes = [
      {
        id: 'disp-1',
        name: 'Health Services Care Coordination Agent Dispatcher',
        metadata: { domain: 'Health Services - Care Coordination', tags: ['agent-dispatcher', 'health-services'] },
        inputMapping: { offset: 100, length: 4 },
        outputMapping: { offset: 104, length: 4 },
      },
      {
        id: 'bus-1',
        name: 'Health Services Interconnect',
        metadata: { domain: 'Health Services - Care Coordination' },
        inputMapping: { offset: 200, length: 8 },
        outputMapping: { offset: 208, length: 4 },
      },
      {
        id: 'trans-1',
        name: 'Fleet Route Monitor',
        metadata: { category: 'transportation' },
        inputMapping: { offset: 300, length: 4 },
        outputMapping: { offset: 304, length: 4 },
      },
    ];
    const edges = [
      { source: 'bus-1', target: 'trans-1' },
      { source: 'trans-1', target: 'disp-1' }, // duplicate cross-domain pair should dedupe
    ];

    const portals = buildDomainPortals(nodes, edges);
    expect(portals.size).toBe(1);
    const meta = portals.get(portalNodeId('healthservices'));
    expect(meta).toBeDefined();
    expect(meta?.domainId).toBe('healthservices');
    expect(meta?.dispatcherCount).toBe(1);
    expect(meta?.dispatchers).toEqual([{ id: 'disp-1', name: 'Health Services Care Coordination Agent Dispatcher' }]);
    expect(meta?.buses).toEqual([
      { id: 'bus-1', name: 'Health Services Interconnect', psIn: '[200:207]', psOut: '[208:211]' },
    ]);
    expect(meta?.semanticLanes).toHaveLength(1);
    expect(meta?.acpPsRegion).toBe('PS[4210:4213]');
    expect(meta?.transportLabel).toBe('Agent Portal');

    const openClawPortals = buildDomainPortals(nodes, edges, { openClawEnabled: true });
    expect(openClawPortals.get(portalNodeId('healthservices'))?.transportLabel).toBe('OpenClaw Portal');
  });
});

describe('A2A & MCP external interconnects (#489)', () => {
  it('identifies synthetic A2A, MCP, and portal node IDs', () => {
    expect(a2aAgentNodeId('doc-reviewer')).toBe('__a2a_agent_doc-reviewer__');
    expect(isA2AAgentNode('__a2a_agent_doc-reviewer__')).toBe(true);
    expect(isA2AAgentNode('machine-1')).toBe(false);
    expect(isMcpGatewayNode(MCP_GATEWAY_NODE_ID)).toBe(true);
    expect(isMcpGatewayNode('machine-1')).toBe(false);
    expect(isExternalInterconnectNode('__a2a_agent_doc-reviewer__')).toBe(true);
    expect(isExternalInterconnectNode(MCP_GATEWAY_NODE_ID)).toBe(true);
    expect(isExternalInterconnectNode(portalNodeId('ai'))).toBe(true);
    expect(isExternalInterconnectNode('machine-1')).toBe(false);
  });

  it('labels portals honestly based on OpenClaw transport state', () => {
    expect(portalDisplayLabel(false)).toBe('Agent Portal');
    expect(portalDisplayLabel(true)).toBe('OpenClaw Portal');
  });

  it('recognises A2A dispatchers from tags and workflow metadata', () => {
    expect(isA2ADispatcherMachine({
      name: 'AI Document Review Workflow',
      metadata: { tags: ['cloneable-template', 'document-workflow-dispatcher'] },
    })).toBe(true);
    expect(isA2ADispatcherMachine({
      name: 'Bound Machine',
      metadata: { agentBinding: { agentName: 'reviewer' } },
    })).toBe(true);
    expect(isA2ADispatcherMachine({
      name: 'Doc Workflow',
      metadata: { documentAssetWorkflow: { agent: 'reviewer' } },
    })).toBe(true);
    expect(isA2ADispatcherMachine({
      name: 'Plain Sensor Monitor',
      metadata: { tags: ['sensor'] },
    })).toBe(false);
  });

  it('builds A2A agent nodes, MCP gateway, and dispatch/tool edges from PE status', () => {
    const nodes = [
      {
        id: 'disp-health',
        name: 'Health Agent Dispatcher',
        metadata: { tags: ['agent-dispatcher', 'health-services'] },
      },
      {
        id: 'ai-doc-review',
        name: 'AI Document Review Workflow',
        metadata: {
          tags: ['cloneable-template', 'document-workflow-dispatcher'],
          agentBinding: { agentName: 'document-reviewer' },
        },
      },
      {
        id: 'plain-1',
        name: 'Thermal Monitor',
        metadata: {},
      },
    ];

    const res = buildExternalInterconnects(nodes, {
      a2aStatus: {
        participation: 'active',
        enabled: true,
        reA2aVersion: '0.1',
        a2aVersion: '1.0',
        acsVersion: '0.1.5',
        policyDigest: 'sha256:abcdef123456',
        directory: { path: '/etc/a2a/dir.json', agentCount: 1, agents: ['document-reviewer'] },
        openSessions: 2,
        telemetry: {
          dispatchesTotal: 5,
          dispatchesDelivered: 4,
          dispatchesParked: 1,
          dispatchesFailed: 0,
          ingressTotal: 4,
          ingressCommitted: 4,
          mcpCallsTotal: 3,
        },
        agbom: {
          reA2aVersion: '0.1',
          a2aVersion: '1.0',
          acsVersion: '0.1.5',
          mcpWrapped: true,
          tlsProfile: 'suite-mtls',
        },
      },
      integrationsStatus: {
        acp: { enabled: false },
        mcp: { enabled: true, connected: true },
      },
      pendingAsksCount: 1,
      openClawEnabled: false,
      portalDomains: ['healthservices'],
    });

    const agentId = a2aAgentNodeId('document-reviewer');
    expect(res.a2aAgents.size).toBe(1);
    const agentMeta = res.a2aAgents.get(agentId)!;
    expect(agentMeta.agentName).toBe('document-reviewer');
    expect(agentMeta.pendingAsksCount).toBe(1);
    expect(agentMeta.linkedDispatchers.map(d => d.id)).toEqual(['disp-health', 'ai-doc-review']);

    expect(res.mcpGateway).not.toBeNull();
    expect(res.mcpGateway!.mcpWrapped).toBe(true);
    expect(res.mcpGateway!.mcpCallsTotal).toBe(3);
    expect(res.mcpGateway!.linkedAgents).toEqual(['document-reviewer']);

    expect(res.edges).toEqual(expect.arrayContaining([
      { source: 'disp-health', target: agentId, kind: 'a2a-dispatch' },
      { source: 'ai-doc-review', target: agentId, kind: 'a2a-dispatch' },
      { source: portalNodeId('healthservices'), target: agentId, kind: 'a2a-dispatch' },
      { source: agentId, target: MCP_GATEWAY_NODE_ID, kind: 'mcp-tool' },
    ]));
  });
});
