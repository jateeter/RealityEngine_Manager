/**
 * The 3D graph's render loop pauses while idle (RealityEngine_Manager#504).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createIdleRenderPause } from '../graph3dIdle';

function harness(hidden = false) {
  const log: string[] = [];
  const graph = {
    pauseAnimation: () => log.push('pause'),
    resumeAnimation: () => log.push('resume'),
  };
  let now = 0;
  let timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const listeners = new Map<string, () => void>();
  const doc = {
    hidden,
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const idle = createIdleRenderPause(graph, {
    idleMs: 3_000,
    doc: doc as any,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (id) => { timers = timers.filter((t) => t.id !== id); },
  });
  const advance = (ms: number) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      due.fn();
    }
  };
  const setHidden = (h: boolean) => { doc.hidden = h; listeners.get('visibilitychange')?.(); };
  return { idle, log, advance, setHidden, listeners };
}

describe('createIdleRenderPause (#504)', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('keeps rendering while the layout settles, then pauses once it has stopped and stayed idle', () => {
    h.idle.wake();
    h.idle.engineTicked();
    h.advance(10_000);
    expect(h.log).toEqual([]); // layout still running: never paused
    h.idle.engineStopped();
    h.advance(2_999);
    expect(h.idle.paused).toBe(false);
    h.advance(1);
    expect(h.idle.paused).toBe(true);
    expect(h.log).toEqual(['pause']);
  });

  it('input resumes a paused loop and it pauses again after the idle period', () => {
    h.idle.engineStopped();
    h.advance(3_000);
    expect(h.log).toEqual(['pause']);
    h.idle.wake(); // pointermove
    expect(h.log).toEqual(['pause', 'resume']);
    h.advance(1_500);
    h.idle.wake(); // still moving: the idle period restarts
    h.advance(2_999);
    expect(h.idle.paused).toBe(false);
    h.advance(1);
    expect(h.log).toEqual(['pause', 'resume', 'pause']);
  });

  it('a data change that reheats the layout stays awake until the layout stops again', () => {
    h.idle.engineStopped();
    h.advance(3_000);
    h.idle.wake(); // graphData changed
    h.idle.engineTicked(); // the next frame ticks the reheated layout
    h.advance(20_000);
    expect(h.idle.paused).toBe(false);
    h.idle.engineStopped();
    h.advance(3_000);
    expect(h.idle.paused).toBe(true);
  });

  it('pauses while the document is hidden and resumes when it is shown', () => {
    h.idle.engineTicked();
    h.setHidden(true);
    expect(h.log).toEqual(['pause']);
    h.idle.wake(); // a data change while hidden does not render
    expect(h.log).toEqual(['pause']);
    h.setHidden(false);
    expect(h.log).toEqual(['pause', 'resume']);
  });

  it('dispose stops its timer and listener and never touches the graph again', () => {
    h.idle.engineStopped();
    h.idle.dispose();
    h.advance(10_000);
    h.idle.wake();
    expect(h.log).toEqual([]);
    expect(h.listeners.has('visibilitychange')).toBe(false);
  });
});
