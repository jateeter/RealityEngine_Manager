// One instance's input space as a strip: the PE's assembled vector binned to
// the strip's width (a bin is lit by its largest set cell), its sources'
// regions beneath, and, when engines are compared, the cells where they differ.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SourceRow } from './universeApi';

const W = 1200;
const CELLS_H = 26, SRC_H = 6, DIFF_H = 5, GAP = 2;

export interface StripProps {
  dimension: number;
  cells: [number, number][];
  sources: SourceRow[];
  differs?: Set<number>;
  testId?: string;
}

export const InputSpaceStrip: React.FC<StripProps> = ({ dimension, cells, sources, differs, testId }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; text: string } | null>(null);
  const dim = Math.max(1, dimension);
  const per = Math.max(1, Math.ceil(dim / W));
  const bins = Math.ceil(dim / per);
  const showDiff = !!differs;
  const H = CELLS_H + GAP + SRC_H + (showDiff ? GAP + DIFF_H : 0);

  const binned = useMemo(() => {
    const max = new Float64Array(bins), count = new Uint32Array(bins), diff = new Uint8Array(bins);
    let peak = 0;
    for (const [i, v] of cells) {
      const b = Math.floor(i / per); if (b >= bins) continue;
      const a = Math.abs(v); count[b] += 1; if (a > max[b]) max[b] = a; if (a > peak) peak = a;
    }
    if (differs) for (const i of differs) { const b = Math.floor(i / per); if (b < bins) diff[b] = 1; }
    return { max, count, diff, peak: peak || 1 };
  }, [cells, differs, per, bins]);

  useEffect(() => {
    const c = ref.current; if (!c) return;
    const g = c.getContext('2d'); if (!g) return;
    const css = getComputedStyle(c);
    const track = css.getPropertyValue('--uv-track').trim() || '#1b2433';
    const lit = css.getPropertyValue('--uv-lit').trim() || '#3987e5';
    const src = css.getPropertyValue('--uv-src').trim() || '#64748b';
    const srcOff = css.getPropertyValue('--uv-src-off').trim() || '#334155';
    const diff = css.getPropertyValue('--uv-diff').trim() || '#e0b44c';
    const bw = W / bins;
    g.clearRect(0, 0, W, H);
    g.fillStyle = track; g.fillRect(0, 0, W, CELLS_H);
    g.fillStyle = lit;
    for (let b = 0; b < bins; b++) {
      if (!binned.count[b]) continue;
      // Any set cell is visible; height grows with the value.
      const h = Math.max(4, Math.round(CELLS_H * Math.min(1, binned.max[b] / binned.peak)));
      g.fillRect(b * bw, CELLS_H - h, Math.max(1, bw), h);
    }
    for (const s of sources) {
      if (!s.region) continue;
      g.fillStyle = s.active ? src : srcOff;
      const x = (s.region.offset / dim) * W, w = Math.max(1, (s.region.length / dim) * W);
      g.fillRect(x, CELLS_H + GAP, w, SRC_H);
    }
    if (showDiff) {
      g.fillStyle = diff;
      for (let b = 0; b < bins; b++) if (binned.diff[b]) g.fillRect(b * bw, H - DIFF_H, Math.max(1, bw), DIFF_H);
    }
  }, [binned, sources, dim, bins, H, showDiff]);

  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const b = Math.min(bins - 1, Math.max(0, Math.floor(fx * bins)));
    const from = b * per, to = Math.min(dim, from + per) - 1;
    const here = sources.filter(s => s.region && s.region.offset <= to && s.region.offset + s.region.length > from);
    const parts = [per === 1 ? `cell ${from}` : `cells ${from}–${to}`];
    parts.push(binned.count[b] ? `${binned.count[b]} set, max ${binned.max[b]}` : 'none set');
    if (binned.diff[b]) parts.push('engines differ');
    if (here.length) parts.push(here.slice(0, 3).map(s => s.name).join(', ') + (here.length > 3 ? ` +${here.length - 3}` : ''));
    setHover({ x: fx * 100, text: parts.join(' · ') });
  };

  return (
    <div className="uv-strip" data-testid={testId}>
      <canvas ref={ref} width={W} height={H} onMouseMove={onMove} onMouseLeave={() => setHover(null)}
        role="img" aria-label={`input space: ${cells.length} cells set of ${dimension}`} />
      {hover && <div className="uv-strip-tip" style={{ left: `${Math.min(80, hover.x)}%` }}>{hover.text}</div>}
    </div>
  );
};
