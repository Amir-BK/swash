/** The settings page: moods on top, one group of settings at a time, actions at the bottom. */
import { GROUPS, PRESETS, SETTINGS, type ChoiceDef, type GroupId, type RangeDef, type SettingDef, type SettingKey, type ToggleDef, type Values } from '../app/settings.ts';
import { Choice } from './controls/choice.ts';
import { DaySlider } from './controls/day.ts';
import { languageSwitch } from './controls/language.ts';
import { arrowTarget, keepFocus, type Row, type RowHost } from './controls/row.ts';
import { Slider } from './controls/slider.ts';
import { Toggle } from './controls/toggle.ts';
import type { Page } from './dock.ts';
import { h, markOverflow, setAttribute, setText, uniqueId } from './dom.ts';
import { icon, type IconName } from './icons.ts';
import { STRINGS } from './language.ts';
import { porthole } from './porthole.ts';
import { Tooltip } from './tooltip.ts';
import type { UiContext } from './types.ts';

const GROUP_KEY = 'swash.ui.group';
const MORE_KEY = 'swash.ui.more';
/** Smallest touch area of a tab, and how far the outer ones may reach into the padding of the page. */
const TAB_REACH = 40;
const TAB_OVERHANG = 12;

export interface PanelAction {
  id: string;
  icon: IconName;
  label: () => string;
  key?: string;
  run: (button: HTMLButtonElement) => void;
}

interface Group { id: GroupId; tab: HTMLButtonElement; list: HTMLElement; rows: Row[]; hasMore: boolean }

const DEFINITIONS = SETTINGS as Record<string, SettingDef>;

export class Panel implements Page {
  readonly element: HTMLElement;
  readonly start: HTMLElement;
  readonly tooltip: Tooltip;
  private readonly groups: Group[];
  private readonly rows = new Map<SettingKey, Row>();
  private readonly moods: HTMLButtonElement[];
  private readonly title = h('h2', { class: 'sw-title' });
  private readonly titleGhost = h('span', { class: 'sw-title sw-title--ghost', 'aria-hidden': 'true' });
  private readonly marker = h('i', { class: 'sw-tabs__marker', 'aria-hidden': 'true' });
  private readonly body = h('div', { class: 'sw-body' });
  private readonly moreButton: HTMLButtonElement;
  private readonly moreLabel = h('span');
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private readonly dirty = new Set<SettingKey>();
  private visible = false;
  private current: Group;
  private more: boolean;
  private scrubTimer = 0;
  private canScroll = false;
  private tabRow = 0;

  constructor(private readonly context: UiContext, actions: PanelAction[], private readonly onResize: () => void, private readonly onScrub: (on: boolean) => void) {
    const { signal, storage } = context;
    const host: RowHost = Object.assign(Object.create(context) as UiContext, { scrub: (row: HTMLElement | null) => this.scrub(row), scrollable: () => this.canScroll });
    this.tooltip = new Tooltip(signal);
    this.more = storage?.getItem(MORE_KEY) === '1';

    this.moods = PRESETS.map((preset, index) => this.createMood(preset, index));
    this.groups = GROUPS.map((group) => this.createGroup(group.id, context.text(group.label), host)).filter((group) => group.rows.length > 0);
    const remembered = storage?.getItem(GROUP_KEY);
    this.current = this.groups.find((group) => group.id === remembered) ?? this.groups[0];

    const tabs = h('div', { class: 'sw-tabs', role: 'tablist', 'aria-label': context.text(STRINGS.settings) }, ...this.groups.map((group) => group.tab), this.marker);
    tabs.addEventListener('keydown', (event) => {
      const next = arrowTarget(event, this.groups.indexOf(this.current), this.groups.length);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      this.select(this.groups[next]);
      this.groups[next].tab.focus();
    }, { signal });

    const moodRow = h('div', { class: 'sw-moods', role: 'radiogroup', 'aria-label': context.text(STRINGS.moods) }, ...this.moods);
    moodRow.addEventListener('keydown', (event) => {
      const at = this.moods.indexOf(document.activeElement as HTMLButtonElement);
      const next = at < 0 ? null : arrowTarget(event, at, this.moods.length);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      this.moods[next].focus();
      this.applyMood(next);
    }, { signal });

    this.moreButton = h('button', { class: 'sw-more', type: 'button' }, this.moreLabel, icon('more'));
    keepFocus(this.moreButton, signal);
    this.moreButton.addEventListener('click', () => this.setMore(!this.more), { signal });

    this.body.append(...this.groups.map((group) => group.list));
    this.body.addEventListener('scroll', () => markOverflow(this.body), { signal, passive: true });
    const foot = h('div', { class: 'sw-foot' }, ...actions.map((action) => this.createAction(action)), h('span', { class: 'sw-foot__gap' }), this.moreButton);
    this.element = h('section', { class: 'sw-page sw-panel', 'aria-label': context.text(STRINGS.settings) },
      h('header', { class: 'sw-head' }, h('div', { class: 'sw-head__titles' }, this.title, this.titleGhost), languageSwitch(context)),
      moodRow, tabs, this.body, foot, this.tooltip.element);
    this.start = this.moods[0] ?? this.current.tab;

    const unsubscribe = context.settings.on('*', (key) => this.changed(key));
    signal.addEventListener('abort', () => { unsubscribe(); clearTimeout(this.scrubTimer); });
    this.select(this.current);
    this.setMore(this.more);
  }

  private createGroup(id: GroupId, label: string, host: RowHost): Group {
    const { signal } = this.context;
    const listId = uniqueId('group'), tabId = uniqueId('tab');
    const entries = Object.entries(DEFINITIONS).filter(([, def]) => def.group === id) as [SettingKey, SettingDef][];
    const rows = entries.map(([key, def]) => {
      const row = this.createRow(key, def, host);
      row.element.classList.toggle('sw-row--advanced', Boolean(def.advanced));
      this.rows.set(key, row);
      return row;
    });
    const tab = h('button', { class: 'sw-tab', type: 'button', role: 'tab', id: tabId, 'aria-controls': listId }, label);
    keepFocus(tab, signal);
    const list = h('div', { class: 'sw-rows', role: 'tabpanel', id: listId, 'aria-labelledby': tabId }, ...rows.map((row) => row.element));
    list.hidden = true;
    const group: Group = { id, tab, list, rows, hasMore: entries.some(([, def]) => def.advanced) };
    tab.addEventListener('click', () => this.select(group), { signal });
    return group;
  }

  private createRow(key: SettingKey, def: SettingDef, host: RowHost): Row {
    if (key === 'time') return new DaySlider(key, def as RangeDef, host);
    if (def.kind === 'range') return new Slider(key, def, host);
    if (def.kind === 'toggle') return new Toggle(key, def as ToggleDef, host);
    return new Choice(key, def as ChoiceDef, host);
  }

  private createMood(preset: (typeof PRESETS)[number], index: number): HTMLButtonElement {
    const { signal } = this.context;
    const defaults = Object.fromEntries(Object.entries(DEFINITIONS).map(([key, def]) => [key, def.value])) as Values;
    const name = this.context.text(preset.label);
    const button = h('button', { class: 'sw-mood', type: 'button', role: 'radio', 'aria-label': name }, porthole(preset.values, defaults), h('i', { class: 'sw-mood__rim' }));
    keepFocus(button, signal);
    button.addEventListener('click', () => this.applyMood(index), { signal });
    // The title line doubles as the label of the window under the pointer.
    const preview = (on: boolean): void => { setText(this.titleGhost, on ? name : ''); this.element.classList.toggle('sw-panel--preview', on && this.title.textContent !== name); };
    button.addEventListener('pointerenter', (event) => { if (event.pointerType !== 'touch') preview(true); }, { signal });
    button.addEventListener('pointerleave', () => preview(false), { signal });
    button.addEventListener('focus', () => { if (button.matches(':focus-visible')) preview(true); }, { signal });
    button.addEventListener('blur', () => preview(false), { signal });
    return button;
  }

  private createAction(action: PanelAction): HTMLButtonElement {
    const { signal } = this.context;
    const button = h('button', { class: 'sw-action', type: 'button', 'aria-label': action.label(), 'aria-keyshortcuts': action.key ?? null }, icon(action.icon));
    keepFocus(button, signal);
    button.addEventListener('click', () => action.run(button), { signal });
    this.tooltip.attach(button, action.label, () => action.key);
    this.buttons.set(action.id, button);
    return button;
  }

  /** Replaces icon and label of an action, for example when full screen starts. */
  updateAction(id: string, name: IconName, label: string): void {
    const button = this.buttons.get(id);
    if (!button) return;
    button.replaceChildren(icon(name));
    setAttribute(button, 'aria-label', label);
  }

  private applyMood(index: number): void {
    this.context.settings.apply(PRESETS[index].values);
    this.element.classList.remove('sw-panel--preview');
  }

  /** The mood whose values are all in place, or -1. */
  private activeMood(): number {
    const { settings } = this.context;
    return PRESETS.findIndex((preset) => Object.entries(preset.values).every(([key, value]) => {
      const now = settings.get(key as SettingKey);
      const def = DEFINITIONS[key];
      return def.kind === 'range' ? Math.abs((now as number) - (value as number)) < def.step / 2 : now === value;
    }));
  }

  private refreshMoods(): void {
    const active = this.activeMood();
    const focusable = Math.max(0, active);
    this.moods.forEach((mood, i) => {
      setAttribute(mood, 'aria-checked', String(i === active));
      setAttribute(mood, 'tabindex', i === focusable ? '0' : '-1');
    });
    setText(this.title, this.context.text(active >= 0 ? PRESETS[active].label : STRINGS.ownMood));
  }

  private changed(key: SettingKey): void {
    // Closed means no work at all. Everything is caught up in enter().
    if (!this.visible) { this.dirty.add(key); return; }
    this.rows.get(key)?.refresh();
    this.refreshMoods();
  }

  enter(): void {
    for (const key of this.dirty) this.rows.get(key)?.refresh();
    this.dirty.clear();
    this.visible = true;
    this.refreshMoods();
    this.fitTabs();
    this.placeMarker();
    this.measure();
  }

  leave(): void {
    this.visible = false;
    this.tooltip.hide();
    this.release();
  }

  openGroup(id: GroupId): void {
    const group = this.groups.find((g) => g.id === id);
    if (group) this.select(group);
  }

  private select(group: Group): void {
    this.current = group;
    for (const other of this.groups) {
      const on = other === group;
      setAttribute(other.tab, 'aria-selected', String(on));
      setAttribute(other.tab, 'tabindex', on ? '0' : '-1');
      other.list.hidden = !on;
    }
    // A group without further entries keeps the place of the button, so nothing in the foot jumps.
    this.moreButton.style.visibility = group.hasMore ? '' : 'hidden';
    this.body.scrollTop = 0;
    try { this.context.storage?.setItem(GROUP_KEY, group.id); } catch { /* private mode */ }
    if (!this.visible) return;
    this.placeMarker();
    this.resized();
  }

  private setMore(on: boolean): void {
    this.more = on;
    this.element.classList.toggle('sw-panel--more', on);
    setAttribute(this.moreButton, 'aria-expanded', String(on));
    setText(this.moreLabel, this.context.text(on ? STRINGS.less : STRINGS.more));
    try { this.context.storage?.setItem(MORE_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    if (this.visible) this.resized();
  }

  private placeMarker(): void {
    const { tab } = this.current;
    this.marker.style.transform = `translateX(${tab.offsetLeft}px) scaleX(${tab.offsetWidth / 100})`;
  }

  /** Call when the space for the page may have changed. */
  resized(): void {
    if (!this.visible) return;
    this.fitTabs();
    this.measure();
    this.onResize();
  }

  private measure(): void { this.canScroll = markOverflow(this.body); }

  /**
   * The words of the tabs stand closer together than a finger is wide. Each tab gets a share of the gaps,
   * narrow words a larger one, so every tab answers on at least TAB_REACH pixels and no word loses a part
   * of itself to its neighbour.
   */
  private fitTabs(): void {
    const row = this.marker.parentElement;
    if (!row || row.clientWidth === this.tabRow) return;
    this.tabRow = row.clientWidth;
    const tabs = this.groups.map((group) => group.tab);
    const words = tabs.map((tab) => ({ left: tab.offsetLeft, right: tab.offsetLeft + tab.offsetWidth }));
    const edges = splitRow(words, -TAB_OVERHANG, row.clientWidth + TAB_OVERHANG, TAB_REACH);
    tabs.forEach((tab, i) => {
      tab.style.setProperty('--sw-reach-start', `${(words[i].left - edges[i]).toFixed(2)}px`);
      tab.style.setProperty('--sw-reach-end', `${(edges[i + 1] - words[i].right).toFixed(2)}px`);
    });
  }

  private scrub(row: HTMLElement | null): void {
    clearTimeout(this.scrubTimer);
    if (!row) {
      // A short pause, people often grab the same slider again.
      this.scrubTimer = window.setTimeout(() => this.release(), 260);
      return;
    }
    for (const other of this.rows.values()) other.element.classList.toggle('sw-row--live', other.element === row);
    this.element.classList.add('sw-panel--scrub');
    this.onScrub(true);
  }

  private release(): void {
    clearTimeout(this.scrubTimer);
    if (!this.element.classList.contains('sw-panel--scrub')) return;
    this.element.classList.remove('sw-panel--scrub');
    for (const row of this.rows.values()) row.element.classList.remove('sw-row--live');
    this.onScrub(false);
  }
}

/**
 * Splits a row of words into touch areas. Edge k lies between word k - 1 and word k, the outer edges
 * between start and end. An area narrower than min takes room from neighbours that have some to spare.
 */
export function splitRow(words: readonly { left: number; right: number }[], start: number, end: number, min: number): number[] {
  const n = words.length;
  if (n === 0) return [];
  const lowest = (k: number): number => (k === 0 ? start : words[k - 1].right);
  const highest = (k: number): number => (k === n ? end : words[k].left);
  const edges = Array.from({ length: n + 1 }, (_, k) => (k === 0 ? Math.max(start, words[0].left - 5) : k === n ? Math.min(end, words[n - 1].right + 5) : (lowest(k) + highest(k)) / 2));
  const spare = (i: number): number => (i < 0 || i >= n ? Infinity : Math.max(0, edges[i + 1] - edges[i] - min));
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < n; i++) {
      let need = min - (edges[i + 1] - edges[i]);
      if (need <= 0) continue;
      const left = Math.min(need, edges[i] - lowest(i), spare(i - 1));
      edges[i] -= left;
      need -= left;
      edges[i + 1] += Math.max(0, Math.min(need, highest(i + 1) - edges[i + 1], spare(i + 1)));
    }
  }
  return edges;
}
