import { api } from './api';
import { readWindowInstance } from './windowBinding';
import type { EngineInstance } from './types';
import { useEffect, useState } from 'react';
import { useVisualizerStore } from './store';
import RealityEnginePanelView from './views/RealityEnginePanelView';
import { PerceptualEngineView } from './views/PerceptualEngineView';
import { KlinePanelView } from './klines/KlinePanelView';
import { UniverseView } from './universe/UniverseView';

function App() {
  const { currentView, activeEngineId, setActiveEngineId, connectWebSocket, disconnectWebSocket } = useVisualizerStore();
  const [instances, setInstances] = useState<EngineInstance[]>([]);

  useEffect(() => {
    (window as any).useVisualizerStore = useVisualizerStore;
  }, []);

  useEffect(() => {
    let stopped = false;
    const refresh = async () => {
      try {
        const data = await api.getEngines(); if (stopped) return;
        setInstances(data.instances);
        if (useVisualizerStore.getState().activeEngineId === null && data.instances.length) setActiveEngineId(data.instances[0].id);
      } catch { /* leave explicit unavailable bindings intact */ }
    };
    const history = () => setActiveEngineId(readWindowInstance());
    void refresh(); const timer = setInterval(refresh, 10000);
    window.addEventListener('popstate', history); window.addEventListener('re:engines-changed', refresh);
    return () => { stopped = true; clearInterval(timer); window.removeEventListener('popstate', history); window.removeEventListener('re:engines-changed', refresh); };
  }, []);

  useEffect(() => {
    if (activeEngineId === null) return;
    setActiveEngineId(activeEngineId);
    connectWebSocket();
    return () => disconnectWebSocket();
  }, [activeEngineId]); // eslint-disable-line react-hooks/exhaustive-deps

  const instance = instances.find(i => i.id === activeEngineId);
  const unavailable = !instance || (instance.status && instance.status !== 'running');
  const title = `Manager · ${activeEngineId ?? 'unbound'} (${instance?.runtime ?? 'unavailable'})${unavailable ? ' · unavailable' : ''}`;
  useEffect(() => { document.title = title; }, [title]);
  return <>
    <div data-testid="window-engine-binding" data-instance={activeEngineId ?? ""} data-status={unavailable ? "unavailable" : "running"} role="status" style={{ padding: '4px 12px', color: 'var(--re-text, #ccc)', background: 'var(--re-bg, #171a20)' }}>{title}</div>
    {currentView === 'universe' ? <UniverseView /> : currentView === 'klines' ? <KlinePanelView /> : currentView === 'perceptual-engine' ? <PerceptualEngineView /> : <RealityEnginePanelView />}
  </>;

}

export default App;
