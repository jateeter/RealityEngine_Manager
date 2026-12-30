import { createBoundHttp } from './windowBinding';
import {
  Machine,
  EngineStats,
  SimulationState,
  PESource,
  HealthStatus,
  EngineActive,
  PEState,
  PEIntegrationsStatus,
  PEA2AStatus,
  PEA2AAsksResponse,
  PEA2AResolveAskResponse,
  EngineRegistry,
  FrameStarterStatus,
  AauthPolicyStatus,
  AauthVerificationPolicy,
  PEFullState,
  PEPushResult,
  PEMatchAlgorithm,
  PEBootstrapResult,
  EngineInstance,
} from './types';
import { useVisualizerStore } from './store';
import { filterMachines, selectedIds } from './machineSelection';

const http = createBoundHttp({ timeout: 10_000 });

export const api = {
  // ── Machines (RE) ─────────────────────────────────────────────────────────
  /**
   * The machines the visualizations view: the active engine's machines,
   * narrowed to the selection in Visualizer Settings (#390; every machine when
   * nothing is selected). Every view reads machines through here.
   */
  async getMachines(): Promise<Machine[]> {
    const { activeEngineId, machineSelections } = useVisualizerStore.getState();
    return filterMachines(await api.getAllMachines(), selectedIds(machineSelections, activeEngineId));
  },

  /** Every machine the active engine holds, whatever is selected. */
  async getAllMachines(): Promise<Machine[]> {
    const response = await http.get('/api/machines');
    return response.data.machines;
  },

  // ── Engine instances (RealityEngine_CI#963 launch hook) ───────────────────
  /** Start a rust or go voter in the running universe; CI builds and starts it. */
  async addEngineInstance(runtime: string): Promise<EngineInstance> {
    const response = await http.post('/api/engines/instances', { runtime }, { timeout: 15 * 60_000 });
    return response.data.instance;
  },

  /** Stop a rust or go instance and remove it from the instance registry. */
  async removeEngineInstance(id: string): Promise<void> {
    await http.delete(`/api/engines/instances/${encodeURIComponent(id)}`, { timeout: 120_000 });
  },

  async getMachine(id: string): Promise<Machine> {
    const response = await http.get(`/api/machines/${id}`);
    return response.data.machine;
  },

  // ── RE health & status ────────────────────────────────────────────────────
  async getREHealth(): Promise<HealthStatus> {
    const response = await http.get('/api/health');
    return response.data;
  },

  async getEngineStats(): Promise<EngineStats> {
    const response = await http.get('/api/engine/stats');
    return response.data;
  },

  async getEngineActive(): Promise<EngineActive> {
    const response = await http.get('/api/engine/active');
    return response.data;
  },

  async getSimulationState(): Promise<SimulationState> {
    const response = await http.get('/api/perceptual-simulation/state');
    return response.data;
  },

  async getRuntimeMetrics(): Promise<Record<string, any>> {
    const response = await http.get('/api/runtime/metrics');
    return response.data;
  },

  // ── PE health & status ────────────────────────────────────────────────────
  async getPEHealth(): Promise<HealthStatus> {
    const response = await http.get('/api/pe/health');
    return response.data;
  },

  async getPEState(): Promise<PEState> {
    const response = await http.get('/api/pe/state');
    return response.data;
  },

  async getPESources(): Promise<PESource[]> {
    const response = await http.get('/api/pe/sources');
    return response.data.sources ?? response.data;
  },

  async getPEIntegrationsStatus(): Promise<PEIntegrationsStatus> {
    const response = await http.get('/api/pe/integrations/status');
    return response.data;
  },

  async getPEA2AStatus(): Promise<PEA2AStatus> {
    const response = await http.get('/api/pe/integrations/a2a/status');
    return response.data;
  },

  async getPEA2AAsks(status?: string): Promise<PEA2AAsksResponse> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const response = await http.get(`/api/pe/integrations/a2a/asks${qs}`);
    return response.data;
  },

  async resolvePEA2AAsk(
    askId: string,
    decision: 'approve' | 'deny',
    approver: string,
    reason?: string,
  ): Promise<PEA2AResolveAskResponse> {
    const response = await http.post(`/api/pe/integrations/a2a/asks/${encodeURIComponent(askId)}`, {
      decision,
      approver,
      ...(reason ? { reason } : {}),
    });
    return response.data;
  },

  // Settings › AAuth verification (RealityEngine_CI AAUTH_PROFILE § 5.5).
  async getAauthPolicy(): Promise<AauthPolicyStatus> {
    return (await http.get('/api/aauth/verification-policy')).data;
  },

  async setAauthPolicy(policy: AauthVerificationPolicy): Promise<AauthPolicyStatus> {
    return (await http.put('/api/aauth/verification-policy', policy)).data;
  },

  // ── Multi-engine registry ─────────────────────────────────────────────────
  // Visualizer Settings › Agentic workflow (RealityEngine_CI#972).
  async getFrameStarters(): Promise<{ instances: FrameStarterStatus[] }> {
    return (await http.get('/api/frame-starter')).data;
  },

  async setFrameStarter(id: string, frameStarter: string, frameOracle: string | null): Promise<FrameStarterStatus> {
    const body = frameStarter === 'delegate' ? { frameStarter, frameOracle } : { frameStarter };
    return (await http.put(`/api/frame-starter/${encodeURIComponent(id)}`, body)).data;
  },

  /** Sets every PE's frame selection, read back per PE. */
  async setFrameSelect(frameSelect: Array<{ machine: string; sequence?: string }>): Promise<{ instances: FrameStarterStatus[] }> {
    return (await http.put('/api/frame-starter/select', { frameSelect })).data;
  },

  async getEngines(): Promise<EngineRegistry> {
    const response = await http.get('/api/engines');
    return response.data;
  },

  async setActiveEngine(id: string): Promise<{ activeId: string; re_url: string; pe_url: string }> {
    const response = await http.post('/api/engines/active', { id });
    return response.data;
  },

  // ── PE management (full state + mutations) ────────────────────────────────
  async getPEFullState(): Promise<PEFullState> {
    const response = await http.get('/api/pe/state');
    return response.data;
  },

  async pePush(): Promise<PEPushResult> {
    const response = await http.post('/api/pe/push');
    return response.data;
  },

  async peStartAuto(intervalMs: number): Promise<void> {
    await http.post('/api/pe/auto/start', { intervalMs });
  },

  async peStopAuto(): Promise<void> {
    await http.post('/api/pe/auto/stop');
  },

  async peReset(): Promise<void> {
    await http.post('/api/pe/reset');
  },

  async peSetMatchAlgorithm(algo: PEMatchAlgorithm): Promise<void> {
    await http.patch('/api/pe/config', { matchAlgorithm: algo });
  },

  async peAddSource(config: Omit<PESource, 'id'>): Promise<PESource> {
    const response = await http.post('/api/pe/sources', config);
    return response.data.source ?? response.data;
  },

  async peUpdateSource(id: string, patch: Partial<PESource>): Promise<PESource> {
    const response = await http.patch(`/api/pe/sources/${id}`, patch);
    return response.data.source ?? response.data;
  },

  async peDeleteSource(id: string): Promise<void> {
    await http.delete(`/api/pe/sources/${id}`);
  },

  async peBootstrapFromMachines(opts?: { machineIds?: string[] }): Promise<PEBootstrapResult> {
    const body = opts?.machineIds !== undefined ? { machineIds: opts.machineIds } : {};
    const response = await http.post('/api/pe/sources/bootstrap-from-machines', body);
    return response.data;
  },

  // ── MQTT bridge ────────────────────────────────────────────────────────────
  async getMqttStatus(): Promise<import('./types').MqttBridgeStatus> {
    const r = await http.get('/api/pe/mqtt/status');
    return r.data;
  },

  async getMqttMappings(): Promise<import('./types').MqttMappingsResponse> {
    const r = await http.get('/api/pe/mqtt/mappings');
    return r.data;
  },

  async getMqttExample(): Promise<object> {
    const r = await http.get('/api/pe/mqtt/example');
    return r.data;
  },

  async mqttEnable(brokerUrl: string, mappings: object): Promise<{ mappings?: number; warnings?: string[] }> {
    const r = await http.post('/api/pe/mqtt/enable', { brokerUrl, mappings });
    return r.data;
  },

  async mqttDisable(): Promise<void> {
    await http.post('/api/pe/mqtt/disable');
  },

  async mqttUpdateMappings(mappings: object): Promise<{ mappings?: number; warnings?: string[] }> {
    const r = await http.put('/api/pe/mqtt/mappings', mappings);
    return r.data;
  },
};
