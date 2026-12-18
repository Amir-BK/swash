/**
 * Always-on compact FPS pill + tilde (~ / Backquote) interactive debug & storm lab menu.
 * Uses no backdrop-filter so opening it never adds GPU overhead while profiling.
 */
import { h, setText } from './dom.ts';
import type { UiContext } from './types.ts';

const BADGE_KEY = 'swash.fps-badge';
const HISTORY = 60;

export interface DebugPass {
  name: string;
  ms: number;
}

export interface DebugSnapshot {
  fps: number;
  low1Fps: number;
  intervalMs: number;
  gpuMs?: number;
  simMs?: number;
  picMs?: number;
  cpuMs: number;
  width: number;
  height: number;
  scalePct: number;
  waterSteps: number;
  sprayAlive: number;
  physicsBodies: number;
  physicsAwake: number;
  cloudStatus: string;
  weather: string;
  overcast: number;
  rain: number;
  wetness: number;
  gust: number;
  flashLux: number;
  paused: boolean;
  adaptive: boolean;
  statsShown: boolean;
  god: boolean;
  passes: DebugPass[];
  historyMs: readonly number[];
  /** Optional display refresh hint in Hz. */
  displayHz: number;
}

export interface DebugCallbacks {
  strike(): void;
  setWeather(weather: string): void;
  setTime(hour: number): void;
  togglePause(): void;
  rearrangeClouds(): void;
  resetBeach(): void;
  toggleStats(): void;
  toggleAdaptive(): void;
  toggleGod(): void;
}

const WEATHERS = [
  { id: 'clear', label: 'Clear' },
  { id: 'fair', label: 'Fair' },
  { id: 'towers', label: 'Towers' },
  { id: 'squall', label: 'Squall' },
  { id: 'storm', label: 'Storm' },
] as const;

const TIMES = [
  { hour: 7.5, label: 'Morning' },
  { hour: 12.5, label: 'Noon' },
  { hour: 17.5, label: 'Golden' },
  { hour: 19.25, label: 'Dusk' },
  { hour: 22.5, label: 'Night' },
] as const;

export class DebugMenu {
  readonly badge: HTMLButtonElement;
  readonly panel: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly badgeFps: HTMLElement;
  private readonly badgeMs: HTMLElement;
  private readonly statFps: HTMLElement;
  private readonly statLow: HTMLElement;
  private readonly statGpu: HTMLElement;
  private readonly graph: HTMLCanvasElement;
  private readonly ctx2d: CanvasRenderingContext2D | null;
  private readonly kvCpu: HTMLElement;
  private readonly kvSplit: HTMLElement;
  private readonly kvRes: HTMLElement;
  private readonly kvWater: HTMLElement;
  private readonly kvSpray: HTMLElement;
  private readonly kvPhys: HTMLElement;
  private readonly kvClouds: HTMLElement;
  private readonly passList: HTMLElement;
  private readonly weatherBtns = new Map<string, HTMLButtonElement>();
  private readonly miniOvercast: HTMLElement;
  private readonly miniRain: HTMLElement;
  private readonly miniWet: HTMLElement;
  private readonly miniGust: HTMLElement;
  private readonly btnBadge: HTMLButtonElement;
  private readonly btnStats: HTMLButtonElement;
  private readonly btnPause: HTMLButtonElement;
  private readonly btnAdaptive: HTMLButtonElement;
  private readonly btnGod: HTMLButtonElement;
  private callbacks: DebugCallbacks | null = null;
  private last: DebugSnapshot | null = null;
  private badgeOn: boolean;
  open = false;

  constructor(private readonly context: UiContext, private readonly onToggle: (open: boolean) => void) {
    this.badgeOn = loadBadgePref(context.storage);

    // Always-visible compact FPS pill.
    this.dot = h('span', { class: 'sw-fps-pill__dot' });
    this.badgeFps = h('span', {}, '-- fps');
    this.badgeMs = h('span', { class: 'sw-fps-pill__ms' }, '· -- ms');
    this.badge = h('button', {
      class: 'sw-fps-pill',
      type: 'button',
      title: 'Toggle debug menu (~)',
    }, this.dot, this.badgeFps, this.badgeMs, h('span', { class: 'sw-fps-pill__key' }, '~'));
    this.badge.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onToggle(!this.open);
    });
    this.badge.hidden = !this.badgeOn;

    // Collapsible debug panel.
    const closeBtn = h('button', { class: 'sw-debug__close', type: 'button', 'aria-label': 'Close debug menu' }, '×');
    closeBtn.addEventListener('click', () => this.onToggle(false));
    const head = h('div', { class: 'sw-debug__head' },
      h('span', { class: 'sw-debug__title' }, 'Debug', h('span', { class: 'sw-fps-pill__key' }, '~')),
      closeBtn,
    );

    this.statFps = h('div', { class: 'sw-debug__stat-value' }, '--');
    this.statLow = h('div', { class: 'sw-debug__stat-value' }, '--');
    this.statGpu = h('div', { class: 'sw-debug__stat-value' }, '–');
    const hero = h('div', { class: 'sw-debug__hero' },
      h('div', { class: 'sw-debug__stat' }, h('div', { class: 'sw-debug__stat-label' }, 'FPS'), this.statFps),
      h('div', { class: 'sw-debug__stat' }, h('div', { class: 'sw-debug__stat-label' }, '1% Low'), this.statLow),
      h('div', { class: 'sw-debug__stat' }, h('div', { class: 'sw-debug__stat-label' }, 'GPU'), this.statGpu),
    );

    this.graph = h('canvas', { class: 'sw-debug__graph', width: '296', height: '44' });
    this.ctx2d = this.graph.getContext('2d');

    this.kvCpu = h('span', { class: 'sw-debug__v' }, '--');
    this.kvSplit = h('span', { class: 'sw-debug__v' }, '–');
    this.kvRes = h('span', { class: 'sw-debug__v' }, '--');
    this.kvWater = h('span', { class: 'sw-debug__v' }, '--');
    this.kvSpray = h('span', { class: 'sw-debug__v' }, '--');
    this.kvPhys = h('span', { class: 'sw-debug__v' }, '--');
    this.kvClouds = h('span', { class: 'sw-debug__v' }, '--');
    const kv = h('div', { class: 'sw-debug__kv' },
      h('span', { class: 'sw-debug__k' }, 'CPU / Frame'), this.kvCpu,
      h('span', { class: 'sw-debug__k' }, 'Sim / Pic'), this.kvSplit,
      h('span', { class: 'sw-debug__k' }, 'Resolution'), this.kvRes,
      h('span', { class: 'sw-debug__k' }, 'Water steps'), this.kvWater,
      h('span', { class: 'sw-debug__k' }, 'Spray drops'), this.kvSpray,
      h('span', { class: 'sw-debug__k' }, 'Physics'), this.kvPhys,
      h('span', { class: 'sw-debug__k' }, 'Cloud Lab'), this.kvClouds,
    );

    this.passList = h('div', { class: 'sw-debug__passes' });

    // Weather & Storm Lab
    const weatherRow = h('div', { class: 'sw-debug__btns' });
    for (const w of WEATHERS) {
      const btn = h('button', { class: 'sw-debug__btn', type: 'button' }, w.label);
      btn.addEventListener('click', () => this.callbacks?.setWeather(w.id));
      this.weatherBtns.set(w.id, btn);
      weatherRow.append(btn);
    }
    const strikeBtn = h('button', { class: 'sw-debug__btn sw-debug__btn--strike', type: 'button' }, '⚡ Strike');
    strikeBtn.addEventListener('click', () => this.callbacks?.strike());
    weatherRow.append(strikeBtn);

    this.miniOvercast = h('span', { class: 'sw-debug__mini-v' }, '0%');
    this.miniRain = h('span', { class: 'sw-debug__mini-v' }, '0%');
    this.miniWet = h('span', { class: 'sw-debug__mini-v' }, '0%');
    this.miniGust = h('span', { class: 'sw-debug__mini-v' }, '0%');
    const stormGrid = h('div', { class: 'sw-debug__storm-grid' },
      h('div', { class: 'sw-debug__mini' }, h('span', { class: 'sw-debug__mini-k' }, 'Cover'), this.miniOvercast),
      h('div', { class: 'sw-debug__mini' }, h('span', { class: 'sw-debug__mini-k' }, 'Rain'), this.miniRain),
      h('div', { class: 'sw-debug__mini' }, h('span', { class: 'sw-debug__mini-k' }, 'Wet'), this.miniWet),
      h('div', { class: 'sw-debug__mini' }, h('span', { class: 'sw-debug__mini-k' }, 'Gust'), this.miniGust),
    );

    const timeRow = h('div', { class: 'sw-debug__btns', style: 'margin-top:6px' });
    for (const tm of TIMES) {
      const btn = h('button', { class: 'sw-debug__btn', type: 'button' }, tm.label);
      btn.addEventListener('click', () => this.callbacks?.setTime(tm.hour));
      timeRow.append(btn);
    }

    // Engine toggles
    this.btnBadge = h('button', { class: 'sw-debug__btn', type: 'button' }, 'FPS badge');
    this.btnBadge.addEventListener('click', () => this.setBadgeVisible(!this.badgeOn));
    this.btnStats = h('button', { class: 'sw-debug__btn', type: 'button' }, 'Timings (T)');
    this.btnStats.addEventListener('click', () => this.callbacks?.toggleStats());
    this.btnPause = h('button', { class: 'sw-debug__btn', type: 'button' }, 'Pause sim');
    this.btnPause.addEventListener('click', () => this.callbacks?.togglePause());
    this.btnAdaptive = h('button', { class: 'sw-debug__btn', type: 'button' }, 'Adaptive res');
    this.btnAdaptive.addEventListener('click', () => this.callbacks?.toggleAdaptive());
    this.btnGod = h('button', { class: 'sw-debug__btn', type: 'button' }, 'God mode');
    this.btnGod.addEventListener('click', () => this.callbacks?.toggleGod());
    const btnClouds = h('button', { class: 'sw-debug__btn', type: 'button' }, 'Rearrange clouds');
    btnClouds.addEventListener('click', () => this.callbacks?.rearrangeClouds());
    const btnReset = h('button', { class: 'sw-debug__btn sw-debug__btn--warn', type: 'button' }, 'Reset beach');
    btnReset.addEventListener('click', () => this.callbacks?.resetBeach());

    const toggles = h('div', { class: 'sw-debug__btns' },
      this.btnBadge, this.btnStats, this.btnPause, this.btnAdaptive, this.btnGod, btnClouds, btnReset,
    );

    this.panel = h('div', { class: 'sw-debug', role: 'dialog', 'aria-label': 'Debug menu' },
      head,
      hero,
      this.graph,
      kv,
      h('div', { class: 'sw-debug__section' }, h('div', { class: 'sw-debug__sec-title' }, 'GPU Passes'), this.passList),
      h('div', { class: 'sw-debug__section' }, h('div', { class: 'sw-debug__sec-title' }, 'Weather & Time'), weatherRow, stormGrid, timeRow),
      h('div', { class: 'sw-debug__section' }, h('div', { class: 'sw-debug__sec-title' }, 'Engine'), toggles),
    );
    this.panel.hidden = true;
    this.syncToggleButtons();
  }

  attach(callbacks: DebugCallbacks): void {
    this.callbacks = callbacks;
  }

  setOpen(on: boolean): void {
    this.open = on;
    this.panel.hidden = !on;
    if (on && this.last) this.renderPanel(this.last);
  }

  setBadgeVisible(on: boolean): void {
    this.badgeOn = on;
    this.badge.hidden = !on;
    try { this.context.storage?.setItem(BADGE_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    this.syncToggleButtons();
  }

  update(snapshot: DebugSnapshot): void {
    this.last = snapshot;
    const rounded = Math.round(snapshot.fps);
    if (this.badgeOn) {
      setText(this.badgeFps, `${rounded} fps`);
      setText(this.badgeMs, `· ${snapshot.intervalMs.toFixed(1)} ms`);
      this.dot.classList.toggle('sw-fps-pill__dot--warn', rounded >= 30 && rounded < 55);
      this.dot.classList.toggle('sw-fps-pill__dot--bad', rounded < 30);
    }
    if (this.open) this.renderPanel(snapshot);
  }

  private syncToggleButtons(): void {
    this.btnBadge.classList.toggle('sw-debug__btn--active', this.badgeOn);
    if (!this.last) return;
    this.btnStats.classList.toggle('sw-debug__btn--active', this.last.statsShown);
    this.btnPause.classList.toggle('sw-debug__btn--active', this.last.paused);
    this.btnAdaptive.classList.toggle('sw-debug__btn--active', this.last.adaptive);
    this.btnGod.classList.toggle('sw-debug__btn--active', this.last.god);
  }

  private renderPanel(s: DebugSnapshot): void {
    const fps = Math.round(s.fps);
    setText(this.statFps, `${fps}`);
    this.statFps.classList.toggle('sw-debug__stat-value--good', fps >= 55);
    this.statFps.classList.toggle('sw-debug__stat-value--warn', fps >= 30 && fps < 55);
    this.statFps.classList.toggle('sw-debug__stat-value--bad', fps < 30);

    setText(this.statLow, `${Math.round(s.low1Fps)}`);
    setText(this.statGpu, s.gpuMs !== undefined ? `${s.gpuMs.toFixed(1)} ms` : 'n/a');

    setText(this.kvCpu, `${s.cpuMs.toFixed(2)} ms · ${s.intervalMs.toFixed(1)} ms${s.displayHz ? ` (${s.displayHz} Hz)` : ''}`);
    setText(this.kvSplit, s.simMs !== undefined && s.picMs !== undefined ? `${s.simMs.toFixed(2)} / ${s.picMs.toFixed(2)} ms` : '–');
    setText(this.kvRes, `${s.width}×${s.height} (${s.scalePct}%)`);
    setText(this.kvWater, `${s.waterSteps} substeps`);
    setText(this.kvSpray, `${s.sprayAlive}`);
    setText(this.kvPhys, `${s.physicsAwake} awake / ${s.physicsBodies}`);
    setText(this.kvClouds, s.cloudStatus);

    for (const [id, btn] of this.weatherBtns) btn.classList.toggle('sw-debug__btn--active', id === s.weather);
    setText(this.miniOvercast, `${Math.round(s.overcast * 100)}%`);
    setText(this.miniRain, `${Math.round(s.rain * 100)}%`);
    setText(this.miniWet, `${Math.round(s.wetness * 100)}%`);
    setText(this.miniGust, `${Math.round(s.gust * 100)}%`);

    this.renderGraph(s.historyMs);
    this.renderPasses(s.passes);
    this.syncToggleButtons();
  }

  private renderGraph(samples: readonly number[]): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const w = this.graph.width;
    const hPx = this.graph.height;
    ctx.clearRect(0, 0, w, hPx);

    const maxMs = 40;
    const drawLine = (ms: number, color: string): void => {
      const y = hPx - (ms / maxMs) * hPx;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    };
    // 60 fps (16.7 ms) and 30 fps (33.3 ms) reference lines.
    drawLine(16.7, 'rgba(74, 222, 128, 0.35)');
    drawLine(33.3, 'rgba(248, 113, 113, 0.35)');

    const count = samples.length;
    if (count === 0) return;
    const barW = w / HISTORY;
    const offset = HISTORY - count;
    for (let i = 0; i < count; i++) {
      const ms = samples[i];
      const clamped = Math.min(ms, maxMs);
      const bh = Math.max(1, (clamped / maxMs) * hPx);
      ctx.fillStyle = ms <= 18 ? '#4ade80' : ms <= 34 ? '#fbbf24' : '#f87171';
      ctx.fillRect((offset + i) * barW, hPx - bh, Math.max(1, barW - 1), bh);
    }
  }

  private renderPasses(passes: DebugPass[]): void {
    if (!passes.length) {
      if (this.passList.textContent !== 'WebGPU timestamp-query unavailable.') {
        this.passList.replaceChildren(h('div', { class: 'sw-debug__muted' }, 'WebGPU timestamp-query unavailable.'));
      }
      return;
    }
    const maxMs = Math.max(0.5, passes[0].ms);
    const nodes: HTMLElement[] = [];
    const limit = Math.min(passes.length, 10);
    for (let i = 0; i < limit; i++) {
      const p = passes[i];
      const fill = h('div', { class: 'sw-debug__pass-fill', style: `width:${Math.min(100, (p.ms / maxMs) * 100).toFixed(1)}%` });
      nodes.push(h('div', { class: 'sw-debug__pass' },
        h('span', { class: 'sw-debug__pass-name' }, p.name),
        h('div', { class: 'sw-debug__pass-bar' }, fill),
        h('span', { class: 'sw-debug__pass-ms' }, `${p.ms.toFixed(2)}`),
      ));
    }
    this.passList.replaceChildren(...nodes);
  }
}

function loadBadgePref(storage: Storage | null): boolean {
  try {
    const v = storage?.getItem(BADGE_KEY);
    return v === null || v === undefined ? true : v !== '0';
  } catch {
    return true;
  }
}
