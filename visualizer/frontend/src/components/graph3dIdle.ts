/**
 * Pause a 3d-force-graph's render loop while nothing changes (#504).
 *
 * 3d-force-graph runs one requestAnimationFrame cycle for its whole life: each
 * frame ticks the d3 layout and renders the scene, whether or not anything
 * moved. A visible machine graph of 1605 nodes kept about one CPU core busy
 * indefinitely, even after the layout settled and with no Manager running.
 * On the 16 GB MacBook two such tabs helped push the host into swap during
 * the #393 live run.
 *
 * The loop is paused once the layout has stopped and nothing has woken it
 * for `idleMs`, and whenever the document is hidden. It is resumed by wake():
 * on pointer and wheel input (hover detection and the orbit controls run
 * inside the same loop), on resize, on every data or style change, and when
 * the document becomes visible again. The layout only advances while the
 * loop runs, so a data change must wake it; the layout's own ticks then keep
 * it awake until onEngineStop.
 */

export interface PausableRenderLoop {
  pauseAnimation(): unknown;
  resumeAnimation(): unknown;
}

export interface IdleRenderPauseOptions {
  idleMs?: number;
  doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface IdleRenderPause {
  /** Something changed or the user is interacting: render until idle again. */
  wake(): void;
  /** Feed from the graph's onEngineTick: the layout is moving. */
  engineTicked(): void;
  /** Feed from the graph's onEngineStop: the layout has settled. */
  engineStopped(): void;
  /** Whether the render loop is paused now. */
  readonly paused: boolean;
  dispose(): void;
}

export const IDLE_RENDER_MS = 3_000;

export function createIdleRenderPause(
  graph: PausableRenderLoop,
  {
    idleMs = IDLE_RENDER_MS,
    doc = typeof document === 'undefined' ? undefined : document,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }: IdleRenderPauseOptions = {},
): IdleRenderPause {
  let paused = false;
  // The layout starts hot: a new graph settles before it may idle.
  let engineRunning = true;
  let timer: unknown = null;
  let disposed = false;

  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const pause = () => {
    if (paused || disposed) return;
    paused = true;
    cancelTimer();
    graph.pauseAnimation();
  };
  const scheduleIdle = () => {
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      if (!engineRunning) pause();
    }, idleMs);
  };
  const wake = () => {
    if (disposed) return;
    if (doc?.hidden) return; // stays paused until the document is visible
    if (paused) {
      paused = false;
      graph.resumeAnimation();
    }
    scheduleIdle();
  };
  const onVisibility = () => {
    if (doc?.hidden) pause();
    else wake();
  };
  doc?.addEventListener('visibilitychange', onVisibility);

  return {
    wake,
    engineTicked() {
      engineRunning = true;
    },
    engineStopped() {
      engineRunning = false;
      if (!paused) scheduleIdle();
    },
    get paused() {
      return paused;
    },
    dispose() {
      disposed = true;
      cancelTimer();
      doc?.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
