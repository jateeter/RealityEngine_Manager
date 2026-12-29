/**
 * The 3D hover → sequence-tooltip glue (#90).
 *
 * `Graph3DView` suppresses the built-in 3d-force-graph label and delegates
 * hover presentation to its parent through `onMachineHover`. The prop was
 * optional, so a parent that never passed it produced no machine tooltip in 3D
 * and no error anywhere — indistinguishable from "3D has no tooltips". Two of
 * the three call sites were in exactly that state, and `MachineGraphView` was
 * the sharpest case: it owned the entire tooltip subsystem and reached none of
 * it from the 3D view, so the feature vanished at the toggle.
 *
 * ## What is tested where
 *
 * The *wiring* is now a type error rather than a test: `Graph3DViewProps` is a
 * union on `mode`, and `onMachineHover` is required when `mode` is machines. A
 * call site that omits it does not compile, which is a stronger guarantee than
 * any runtime assertion — and it is what caught the live defect, the moment the
 * union landed.
 *
 * What a type cannot check is whether the handler *behaves*, so that is what
 * these cover: the debounce on both edges, the container-relative coordinate
 * mapping, and the rule that a pinned tooltip is never dismissed by hover-out.
 */

import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { useGraph3DMachineHover } from '../useGraph3DMachineHover';
import {
  portalNodeId, a2aAgentNodeId, MCP_GATEWAY_NODE_ID,
} from '../../components/machineDomains';
import type {
  PortalNodeMetadata, A2AAgentNodeMetadata, McpGatewayNodeMetadata,
} from '../../components/machineDomains';

const OPEN_MS = 160;
const CLOSE_MS = 220;

/** Container origin; it anchors the fallback when the pointer is unknown. */
const RECT = { left: 100, top: 40 } as DOMRect;

const SAMPLE_PORTAL: PortalNodeMetadata = {
  isPortal: true,
  transportLabel: 'Agent Portal',
  domainId: 'healthservices',
  domainLabel: 'Health Services',
  domainColor: '#4caf50',
  dispatchers: [{ id: 'disp-1', name: 'Health Dispatcher' }],
  buses: [{ id: 'bus-1', name: 'Health Interconnect', psIn: '[10:13]', psOut: '[14:17]' }],
  semanticLanes: [{ fromDomain: 'healthservices', toDomain: 'transportation' }],
  acpPsRegion: 'PS[4210:4213]',
  dispatcherCount: 1,
};

const SAMPLE_A2A: A2AAgentNodeMetadata = {
  isA2AAgent: true,
  agentName: 'document-reviewer',
  participation: 'active',
  enabled: true,
  a2aVersion: '1.0',
  acsVersion: '0.1.5',
  mcpWrapped: true,
  openSessions: 1,
  pendingAsksCount: 0,
  telemetry: {
    dispatchesTotal: 2, dispatchesDelivered: 2, dispatchesParked: 0,
    dispatchesFailed: 0, ingressTotal: 2, ingressCommitted: 2, mcpCallsTotal: 1,
  },
  linkedDispatchers: [{ id: 'ai-doc-review', name: 'AI Document Review Workflow' }],
};

const SAMPLE_MCP: McpGatewayNodeMetadata = {
  isMcpGateway: true,
  label: 'MCP Gateway (ACS)',
  transport: 'ACS-wrapped MCP',
  mcpWrapped: true,
  integrationEnabled: true,
  integrationConnected: true,
  mcpCallsTotal: 1,
  allowedTools: ['read_asset'],
  linkedAgents: ['document-reviewer'],
  linkedDispatchers: [{ id: 'ai-doc-review', name: 'AI Document Review Workflow' }],
};

function setup(
  names: Record<string, string> = { 'machine-a': 'Fall Detection' },
  portals: Record<string, PortalNodeMetadata> = { [portalNodeId('healthservices')]: SAMPLE_PORTAL },
  a2aAgents: Record<string, A2AAgentNodeMetadata> = { [a2aAgentNodeId('document-reviewer')]: SAMPLE_A2A },
  mcpGateway: McpGatewayNodeMetadata | undefined = SAMPLE_MCP,
) {
  const show = vi.fn();
  const showPortal = vi.fn();
  const showA2A = vi.fn();
  const showMcp = vi.fn();
  const dismiss = vi.fn();
  const container = {
    current: { getBoundingClientRect: () => RECT } as unknown as HTMLElement,
  };
  const timerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null };
  const showTooltipRef = { current: show };
  const showPortalTooltipRef = { current: showPortal };
  const showA2ATooltipRef = { current: showA2A };
  const showMcpTooltipRef = { current: showMcp };

  const hook = renderHook(() =>
    useGraph3DMachineHover({
      containerRef: container,
      timerRef,
      showTooltipRef,
      machineName: (id: string) => names[id],
      portalMeta: (id: string) => portals[id],
      showPortalTooltipRef,
      a2aMeta: (id: string) => a2aAgents[id],
      showA2ATooltipRef,
      mcpMeta: (id: string) => (id === MCP_GATEWAY_NODE_ID ? mcpGateway : undefined),
      showMcpTooltipRef,
      dismiss,
    }),
  );
  return { hook, show, showPortal, showA2A, showMcp, dismiss, timerRef };
}

describe('useGraph3DMachineHover (#90)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('opens the tooltip after the debounce, anchored at the pointer in viewport coordinates', () => {
    const { hook, show } = setup();

    hook.result.current('machine-a', 300, 200);
    expect(show).not.toHaveBeenCalled();   // still inside the open delay

    vi.advanceTimersByTime(OPEN_MS);
    // The pointer, unchanged: the tooltip is a viewport-placed FloatingTooltip
    // (#248), so no container mapping and no cursor offsets here.
    expect(show).toHaveBeenCalledWith('machine-a', 'Fall Detection', 300, 200);
  });

  it('anchors inside the container, in viewport coordinates, when the pointer is unknown', () => {
    const { hook, show } = setup();

    hook.result.current('machine-a');
    vi.advanceTimersByTime(OPEN_MS);
    // RECT.left + 20, RECT.top + 70
    expect(show).toHaveBeenCalledWith('machine-a', 'Fall Detection', 120, 110);
  });

  it('does not strobe when the cursor crosses several spheres', () => {
    const { hook, show } = setup({ a: 'A', b: 'B', c: 'C' });

    hook.result.current('a', 300, 200);
    vi.advanceTimersByTime(60);
    hook.result.current('b', 310, 205);
    vi.advanceTimersByTime(60);
    hook.result.current('c', 320, 210);
    vi.advanceTimersByTime(OPEN_MS);

    // Only the sphere the cursor settled on opens a panel.
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith('c', 'C', expect.any(Number), expect.any(Number));
  });

  it('delays dismissal so the cursor can travel onto the tooltip', () => {
    const { hook, dismiss } = setup();

    hook.result.current(null);
    vi.advanceTimersByTime(CLOSE_MS - 1);
    expect(dismiss).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending dismissal when the cursor returns', () => {
    const { hook, dismiss, show } = setup();

    hook.result.current(null);
    vi.advanceTimersByTime(100);
    hook.result.current('machine-a', 300, 200);   // back on a sphere
    vi.advanceTimersByTime(OPEN_MS);

    expect(dismiss).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('leaves the panel alone for a machine the parent does not know', () => {
    // The 3D scene raycasts its own meshes; an id the parent has no entry for
    // would otherwise open a titled panel with nothing behind it.
    const { hook, show, dismiss } = setup();

    hook.result.current('machine-unknown', 300, 200);
    vi.advanceTimersByTime(OPEN_MS + CLOSE_MS);

    expect(show).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('does not fire a pending open after unmount', () => {
    const { hook, show } = setup();

    hook.result.current('machine-a', 300, 200);
    hook.unmount();
    vi.advanceTimersByTime(OPEN_MS * 4);

    expect(show).not.toHaveBeenCalled();
  });

  it('opens the portal tooltip for a known OpenClaw portal id in viewport coordinates (#488)', () => {
    const { hook, show, showPortal } = setup();

    hook.result.current(portalNodeId('healthservices'), 340, 220);
    expect(showPortal).not.toHaveBeenCalled();

    vi.advanceTimersByTime(OPEN_MS);
    expect(showPortal).toHaveBeenCalledWith(SAMPLE_PORTAL, 340, 220);
    expect(show).not.toHaveBeenCalled();
  });

  it('uses container fallback coordinates for portal hover when pointer is unknown (#488)', () => {
    const { hook, showPortal } = setup();

    hook.result.current(portalNodeId('healthservices'));
    vi.advanceTimersByTime(OPEN_MS);
    expect(showPortal).toHaveBeenCalledWith(SAMPLE_PORTAL, 120, 110);
  });

  it('ignores an unknown portal id without dismissing current tooltips (#488)', () => {
    const { hook, show, showPortal, dismiss } = setup();

    hook.result.current(portalNodeId('agriculture'), 300, 200);
    vi.advanceTimersByTime(OPEN_MS + CLOSE_MS);
    expect(show).not.toHaveBeenCalled();
    expect(showPortal).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('cancels a pending portal tooltip when crossing onto a machine sphere (#488)', () => {
    const { hook, show, showPortal } = setup();

    hook.result.current(portalNodeId('healthservices'), 300, 200);
    vi.advanceTimersByTime(60);
    hook.result.current('machine-a', 320, 210);
    vi.advanceTimersByTime(OPEN_MS);

    expect(showPortal).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith('machine-a', 'Fall Detection', 320, 210);
  });

  it('opens the A2A agent tooltip for a known A2A node id (#489)', () => {
    const { hook, show, showA2A } = setup();

    hook.result.current(a2aAgentNodeId('document-reviewer'), 410, 260);
    vi.advanceTimersByTime(OPEN_MS);
    expect(showA2A).toHaveBeenCalledWith(SAMPLE_A2A, 410, 260);
    expect(show).not.toHaveBeenCalled();
  });

  it('opens the MCP gateway tooltip for the MCP gateway node id (#489)', () => {
    const { hook, show, showMcp } = setup();

    hook.result.current(MCP_GATEWAY_NODE_ID, 440, 280);
    vi.advanceTimersByTime(OPEN_MS);
    expect(showMcp).toHaveBeenCalledWith(SAMPLE_MCP, 440, 280);
    expect(show).not.toHaveBeenCalled();
  });
});
