/**
 * Keyboard state per action. Keys held for part of a frame count for exactly
 * that part, so a tap covers the same distance at any frame rate, and no tap
 * between two frames gets lost.
 */
import { INPUT_MAP, type ActionId } from '../bindings.ts';

interface Key { down: boolean; since: number; spent: number; amount: number }
export interface KeyEdge { action: ActionId; down: boolean; t: number }

/** Keys that keep working while Ctrl (crouch) is held; every other Ctrl combination belongs to the browser. */
const WITH_CTRL = new Set<ActionId>(['forward', 'back', 'left', 'right', 'down', 'up', 'fast', 'throw', 'use', 'alternate']);

export class Keyboard {
  enabled = true;
  /** Something is in the hand: shortcuts such as Ctrl+R must not cost the visitor the session. */
  busy = false;
  /** Presses and releases since the last frame, in order. */
  readonly edges: KeyEdge[] = [];
  private readonly actions = new Map<string, ActionId[]>();
  private readonly codes = new Map<ActionId, string[]>();
  private readonly keys = new Map<string, Key>();
  private frameStart = 0;
  private guarded = false;

  constructor(
    private readonly target: EventTarget,
    private readonly own: HTMLElement,
    private readonly timeOf: (e: Event) => number,
    overrides: Partial<Record<ActionId, readonly string[]>> = {},
    private readonly onInput: () => void = () => undefined,
    private readonly wanted: (action: ActionId) => boolean = () => true,
  ) {
    for (const { action, keys } of INPUT_MAP) this.bind(action, overrides[action] ?? keys);
    target.addEventListener('keydown', this.onDown, { capture: true });
    target.addEventListener('keyup', this.onUp, { capture: true });
    target.addEventListener('focusin', this.onFocus);
    addEventListener('blur', this.releaseAll);
    document.addEventListener('visibilitychange', this.onVisibility);
    document.addEventListener('fullscreenchange', this.onFullscreen);
  }

  dispose(): void {
    const { target } = this;
    target.removeEventListener('keydown', this.onDown, { capture: true });
    target.removeEventListener('keyup', this.onUp, { capture: true });
    target.removeEventListener('focusin', this.onFocus);
    removeEventListener('blur', this.releaseAll);
    document.removeEventListener('visibilitychange', this.onVisibility);
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    this.guard(false);
  }

  bind(action: ActionId, codes: readonly string[]): void {
    for (const c of this.codes.get(action) ?? []) this.actions.set(c, (this.actions.get(c) ?? []).filter((a) => a !== action));
    this.codes.set(action, [...codes]);
    for (const c of codes) this.actions.set(c, [...(this.actions.get(c) ?? []), action]);
  }

  /** Share of the last frame during which the action was held, 0..1. */
  amount(action: ActionId): number {
    let m = 0;
    for (const c of this.codes.get(action) ?? []) m = Math.max(m, this.keys.get(c)?.amount ?? 0);
    return m;
  }

  /** The key that holds `action` down right now, or else the first key of it. */
  codeOf(action: ActionId): string | undefined {
    const codes = this.codes.get(action) ?? [];
    return codes.find((c) => this.keys.get(c)?.down) ?? codes[0];
  }

  held(action: ActionId): boolean {
    return (this.codes.get(action) ?? []).some((c) => this.keys.get(c)?.down);
  }

  /** Closes the frame that ends at `now` (milliseconds). */
  frame(now: number): void {
    const span = now - this.frameStart;
    for (const [code, k] of this.keys) {
      const ms = k.spent + (k.down ? Math.max(0, now - Math.max(k.since, this.frameStart)) : 0);
      k.amount = span > 0 ? Math.min(1, ms / span) : k.down ? 1 : 0;
      k.spent = 0;
      if (!k.down && k.amount === 0) this.keys.delete(code);
    }
    this.frameStart = now;
  }

  releaseAll = (): void => {
    for (const [code, k] of this.keys) if (k.down) this.up(code, k, Math.max(this.frameStart, k.since));
    this.guard(false);
  };

  private up(code: string, k: Key, t: number): void {
    k.down = false;
    k.spent += Math.max(0, t - Math.max(k.since, this.frameStart));
    for (const action of this.actions.get(code) ?? []) this.edges.push({ action, down: false, t });
  }

  private readonly onDown = (event: Event): void => {
    const e = event as KeyboardEvent;
    // macOS swallows the keyup of anything pressed together with Cmd.
    if (e.metaKey || e.key === 'Meta') { this.releaseAll(); return; }
    if (!this.enabled || e.isComposing || e.defaultPrevented) return;
    const scope = this.scope(e);
    if (scope === 'none') return;
    const actions = this.actions.get(e.code)?.filter(this.wanted);
    if (!actions?.length) return;
    const control = e.code === 'ControlLeft' || e.code === 'ControlRight';
    const letter = /^(Key|Digit)/.test(e.code);
    if (scope === 'letters' && (!letter || e.ctrlKey || e.altKey)) return;
    if (e.ctrlKey && !control && !this.busy && !actions.some((a) => WITH_CTRL.has(a))) return;
    // Keyboard users leave the beach with Shift+Tab and reach the buttons of the UI.
    if (e.code === 'Tab' && e.shiftKey && !this.held('forward')) return;
    e.preventDefault();
    if (control) this.guard(true);
    if (e.repeat) return;
    const t = this.timeOf(e);
    let k = this.keys.get(e.code);
    if (k?.down) return;
    if (!k) this.keys.set(e.code, (k = { down: false, since: 0, spent: 0, amount: 0 }));
    k.down = true;
    k.since = t;
    for (const action of actions) this.edges.push({ action, down: true, t });
    this.onInput();
  };

  private readonly onUp = (event: Event): void => {
    const e = event as KeyboardEvent;
    if (e.key === 'Meta') { this.releaseAll(); return; }
    const k = this.keys.get(e.code);
    if (e.code === 'ControlLeft' || e.code === 'ControlRight') this.guard(false);
    if (!k?.down) return;
    // Without this, letting go of Alt moves the focus to the browser menu.
    e.preventDefault();
    this.up(e.code, k, this.timeOf(e));
    this.onInput();
  };

  /** Text fields get every key, buttons and sliders keep the keys they need themselves. */
  private scope(e: KeyboardEvent): 'all' | 'letters' | 'none' {
    const el = (e.composedPath()[0] ?? e.target) as Element | null;
    if (!(el instanceof Element) || el === this.own || el.contains(this.own)) return 'all';
    return isTextField(el) ? 'none' : 'letters';
  }

  private readonly onFocus = (e: Event): void => {
    const el = (e.composedPath()[0] ?? e.target) as Element | null;
    if (el instanceof Element && isTextField(el)) this.releaseAll();
  };

  private readonly onVisibility = (): void => { if (document.hidden) this.releaseAll(); };

  /** Ctrl+W cannot be caught by a page. While Ctrl crouches, the browser at least asks before it closes the tab. */
  private guard(on: boolean): void {
    if (on === this.guarded) return;
    this.guarded = on;
    if (on) addEventListener('beforeunload', this.ask);
    else removeEventListener('beforeunload', this.ask);
  }

  private readonly ask = (e: BeforeUnloadEvent): void => { e.preventDefault(); };

  /** In full screen the browser lets pages keep such keys. */
  private readonly onFullscreen = (): void => {
    const lock = (navigator as unknown as { keyboard?: { lock?(codes: string[]): Promise<void>; unlock?(): void } }).keyboard;
    if (document.fullscreenElement) void lock?.lock?.(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyR', 'KeyF', 'Tab']).catch(() => undefined);
    else lock?.unlock?.();
  };
}

function isTextField(el: Element): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file', 'image'].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}
