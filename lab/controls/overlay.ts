/** Event stream, state and a strip chart of turn rate and speed, to see smoothness instead of guessing it. */
import type { ControlState } from '../../src/app/controls/index.ts';

const LINES = 22;
const SPAN = 420;

export interface Overlay { event(kind: string, value: unknown): void; frame(dt: number, state: ControlState, ms: number): void }

const brief = (v: unknown): string => JSON.stringify(v, (_, x) => (typeof x === 'number' ? Number(x.toFixed(3)) : x)).replace(/"/g, '');

export function createOverlay(): Overlay {
  const log = document.createElement('div');
  log.className = 'log';
  const info = document.createElement('div');
  info.className = 'state';
  const plot = document.createElement('canvas');
  plot.className = 'plot';
  plot.width = SPAN;
  plot.height = 150;
  document.body.append(log, info, plot);
  const g = plot.getContext('2d')!;
  const rows: { kind: string; text: string; times: number }[] = [];
  let changed = false;
  let yaw = 0, pitch = 0, at = 0, sinceText = 1;

  return {
    event(kind, value) {
      // Work that repeats every frame stays on one line and counts up.
      const top = rows.find((r, i) => r.kind === kind && i < 6);
      if (top) { top.times++; top.text = brief(value); }
      else rows.unshift({ kind, text: brief(value), times: 1 });
      rows.length = Math.min(rows.length, LINES);
      changed = true;
    },
    frame(dt, s, ms) {
      sinceText += dt;
      if (sinceText > 0.1) {
        sinceText = 0;
        info.textContent = `${s.mode}${s.idle ? ' idle' : ''}${s.locked ? ' locked' : ''}  ${s.device}  tool ${s.tool}  cursor ${s.cursor.kind} r ${s.cursor.radius.toFixed(3)}\n`
          + `eye ${s.position.x.toFixed(2)} ${s.position.y.toFixed(2)} ${s.position.z.toFixed(2)}  v ${Math.hypot(s.velocity.x, s.velocity.z).toFixed(2)} m/s  depth ${s.depthAtFeet.toFixed(2)}  under ${s.submersion.toFixed(2)}\n`
          + `hover ${s.hover.kind} ${s.hover.body ?? ''} ${s.hover.distance.toFixed(2)} m  carrying ${s.carrying ?? '-'}  ${ms.toFixed(2)} ms`;
        if (changed) { log.innerHTML = rows.map((r) => `<div>${r.kind}${r.times > 1 ? ` x${r.times}` : ''} ${r.text}</div>`).join(''); changed = false; }
      }
      const x = at++ % SPAN;
      g.clearRect(x, 0, 6, 150);
      const dots: [number, string][] = [[(s.yaw - yaw) / dt, '#7fd4ff'], [(s.pitch - pitch) / dt, '#ffd27f']];
      for (const [v, c] of dots) { g.fillStyle = c; g.fillRect(x, 75 - Math.max(-72, Math.min(72, v * 24)), 1.5, 1.5); }
      g.fillStyle = '#9dffb0';
      g.fillRect(x, 148 - Math.hypot(s.velocity.x, s.velocity.z) * 14, 1.5, 1.5);
      yaw = s.yaw;
      pitch = s.pitch;
    },
  };
}
