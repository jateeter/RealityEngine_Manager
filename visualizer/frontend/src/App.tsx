import { useEffect } from 'react';
import { useVisualizerStore } from './store';
import RealityEnginePanelView from './views/RealityEnginePanelView';
import { PerceptualEngineView } from './views/PerceptualEngineView';
import { KlinePanelView } from './klines/KlinePanelView';
import { UniverseView } from './universe/UniverseView';

function App() {
  const { currentView, connectWebSocket, disconnectWebSocket } = useVisualizerStore();

  useEffect(() => {
    (window as any).useVisualizerStore = useVisualizerStore;
  }, []);

  useEffect(() => {
    connectWebSocket();
    return () => disconnectWebSocket();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (currentView === 'universe') {
    return <UniverseView />;
  }

  if (currentView === 'klines') {
    return <KlinePanelView />;
  }

  if (currentView === 'perceptual-engine') {
    return <PerceptualEngineView />;
  }

  return <RealityEnginePanelView />;
}

export default App;
