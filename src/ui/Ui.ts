/**
 * The whole interface. Everything lives in one element above the canvas, which lets
 * pointer events through wherever nothing is drawn.
 *
 *   const ui = new Ui({ root: document.body, settings, actions, help });
 *   ui.setProgress(0.4, { de: 'Sand wird geschichtet', en: 'Laying the sand' });
 *   await ui.enter();
 */
import type { PhotoMode } from '../app/photo/PhotoMode.ts';
import type { GroupId, Settings, Text } from '../app/settings.ts';
import { lightAt, luminanceAt, type Rgb } from './daylight.ts';
import { Dock } from './dock.ts';
import { h, nextFrame, safeStorage, wait } from './dom.ts';
import { createDefinitions } from './glass.ts';
import { HelpPage } from './help.ts';
import { usualDevice } from './inputs.ts';
import { pick, rememberLanguage, savedLanguage, STRINGS } from './language.ts';
import { Notices, type ToastOptions } from './notices.ts';
import { Panel, type PanelAction } from './panel.ts';
import { PauseMenu } from './pause.ts';
import { PhotoBar } from './photo/PhotoBar.ts';
import { ToolRing } from './ring.ts';
import { StartScreen } from './start.ts';
import { DebugMenu, type DebugCallbacks, type DebugSnapshot } from './debug.ts';
import { Stats, type StatsFrame } from './stats.ts';
import baseCss from './styles/base.css?inline';
import controlsCss from './styles/controls.css?inline';
import debugCss from './styles/debug.css?inline';
import dockCss from './styles/dock.css?inline';
import glassCss from './styles/glass.css?inline';
import helpCss from './styles/help.css?inline';
import noticesCss from './styles/notices.css?inline';
import panelCss from './styles/panel.css?inline';
import pauseCss from './styles/pause.css?inline';
import photoCss from './styles/photo.css?inline';
import ringCss from './styles/ring.css?inline';
import startCss from './styles/start.css?inline';
import { Theme } from './theme.ts';
import { TroubleScreen, troubleFor, type TroubleKind } from './trouble.ts';
import type { HelpEntry, Language, UiActions, UiContext } from './types.ts';

export interface UiOptions {
  /** The interface appends one element to this, usually document.body. */
  root: HTMLElement;
  settings: Settings;
  actions: UiActions;
  /** The input map, shown on the help page and in the first-visit hint. INPUT_MAP of the controls fits as it is. */
  help: readonly HelpEntry[];
  /** For this visit only, instead of the visitor's choice (English until they choose another in the switch). */
  language?: Language;
  /** Let the interface listen for H, P, X, T, V and Escape itself. Default true. */
  keys?: boolean;
  /** Begin with the start screen. Default true. */
  startScreen?: boolean;
}

/**
 * Ego controls as the interface sees them (attachPlay): whether the scene has captured the mouse, a way to capture
 * it, and the app's rest while the pause menu is up.
 */
export interface PlayHooks {
  captured(): boolean;
  /** Only works during a click or key press, or shortly after one. Resolves to whether the browser allowed it. */
  capture(): Promise<boolean>;
  /** The pause menu came up (true) or went (false). */
  paused(on: boolean): void;
}

const HIDDEN_KEY = 'swash.ui.hidden-note';
/** Milliseconds after the mouse was given back in which an Escape only gave it back. */
const ESCAPE_FREED = 300;
/**
 * The keys of the interface itself, listed after those of the scene. Physical positions (event.code) as in the input
 * map; the settings lie on X, which the left hand reaches from W A S D, and nothing in the scene uses.
 */
const OWN_KEYS: HelpEntry[] = [
  { action: 'ui.open', group: 'ui', label: STRINGS.settings, keys: ['KeyX'] },
  { action: 'ui.photo', group: 'ui', label: STRINGS.photoMode, keys: ['KeyP'] },
  { action: 'ui.hide', group: 'ui', label: STRINGS.hide, keys: ['KeyH'] },
  { action: 'ui.stats', group: 'ui', label: STRINGS.stats, keys: ['KeyT'] },
  { action: 'ui.debug', group: 'ui', label: STRINGS.debug, keys: ['Backquote'] },
  { action: 'ui.cursor', group: 'ui', label: STRINGS.cursor, keys: ['KeyV'] },
  { action: 'ui.back', group: 'ui', label: STRINGS.stepBack, keys: ['Escape'] },
];
/** Time to confirm the reset of the beach, in milliseconds. */
const ARMED = 3200;
/** The ring as it is drawn during the warm-up, see warmUp(). */
const WARM_TOOLS = (['hand', 'shovel', 'pour', 'stick', 'ball', 'bucket', 'wall', 'orb'] as const).map((id) => ({ id, label: '' }));

export class Ui {
  readonly element: HTMLElement;
  /** The tool ring of the scene. Built again with the interface when the language changes, so read it when needed. */
  toolRing!: ToolRing;
  private languageNow: Language;
  private context!: UiContext;
  private readonly life = new AbortController();
  /** Ends the parts of one build of the interface, see build(). */
  private built: AbortController | null = null;
  private readonly settings: Settings;
  private readonly actions: UiActions;
  private readonly storage = safeStorage();
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly own: HelpEntry[];
  private readonly withKeys: boolean;
  private readonly style: HTMLStyleElement;
  private readonly theme: Theme;
  private dock!: Dock;
  private panel!: Panel;
  private helpPage!: HelpPage;
  private notices!: Notices;
  private stats!: Stats;
  private debugMenu!: DebugMenu;
  private debugCallbacks: DebugCallbacks | null = null;
  private debugOpen = false;
  private definitions!: SVGSVGElement;
  private start: StartScreen | null = null;
  private starting: boolean;
  /** The start screen is on its way out: it stays as it is through a rebuild. */
  private startLeaving = false;
  private progress: { value: number; label?: Text | string } = { value: 0 };
  /** The camera of the photo mode, once attachCamera() was called, and its bar. */
  private camera: PhotoMode | null = null;
  private photoBar: PhotoBar | null = null;
  private trouble: TroubleScreen | null = null;
  private troubleCause: { cause: TroubleKind | Error | unknown; detail?: string } | null = null;
  /** The invitation to click that is on the screen, if any; a rebuild shows it again. */
  private soundNote: { text?: Text } | null = null;
  private entries: readonly HelpEntry[];
  private scale = 1;
  private ownLight = false;
  private ownLuminance = false;
  private helpFromPanel = false;
  private focusBefore: HTMLElement | null = null;
  private sceneHeld = false;
  private taking = false;
  private soundOn = false;
  private soundAsked = false;
  private armedUntil = 0;
  private warming: Promise<void> = Promise.resolve();
  /** Ego controls, once attachPlay() was called; whether the mouse was ever captured, and when it was last given back. */
  private play: PlayHooks | null = null;
  private pauseMenu: PauseMenu | null = null;
  private played = false;
  private freedAt = -Infinity;
  private resting = false;

  constructor(options: UiOptions) {
    const { settings, actions } = options;
    this.settings = settings;
    this.actions = actions;
    this.languageNow = options.language ?? savedLanguage(this.storage);
    this.withKeys = options.keys !== false;
    this.own = this.withKeys ? OWN_KEYS.filter((entry) => entry.action !== 'ui.photo' || actions.photo) : [];
    this.starting = options.startScreen !== false;
    const { signal } = this.life;
    this.entries = options.help;
    this.element = h('div', { class: 'sw-root' });
    this.style = h('style');
    this.style.textContent = [baseCss, glassCss, dockCss, panelCss, controlsCss, helpCss, ringCss, noticesCss, startCss, photoCss, pauseCss, debugCss].join('\n');
    this.theme = new Theme(this.element);
    this.build();
    if (this.start) this.warming = this.warmUp();
    options.root.append(this.element);

    this.isolate();
    this.measure();
    addEventListener('resize', () => this.measure(), { signal });
    signal.addEventListener('abort', () => this.built?.abort());
    signal.addEventListener('abort', settings.on('time', () => {
      const time = settings.get('time');
      if (!this.ownLuminance) this.theme.setLuminance(luminanceAt(time), true);
      if (this.ownLight) return;
      const light = lightAt(time);
      this.theme.setLight(light.x, light.y, light.colour);
    }, true));
    if (this.withKeys) addEventListener('keydown', (event) => this.shortcut(event), { signal });
    document.addEventListener('fullscreenchange', () => this.showFullscreen(), { signal });
    this.listenForSound();
    const idle = globalThis.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 400));
    idle(() => { if (!signal.aborted) this.toolRing.prepare(); });
  }

  // ------------------------------------------------------------------ language

  /** The language of the interface. */
  get language(): Language { return this.languageNow; }

  /**
   * Switches the interface to another language at once and remembers it for the next visits. Every part is built
   * again in the new words; what was open stays open, and the beach behind it goes on undisturbed.
   */
  setLanguage(language: Language): void {
    rememberLanguage(this.storage, language);
    if (language === this.languageNow) return;
    this.languageNow = language;
    const page = this.dock.page === this.panel ? 'panel' : this.dock.page === this.helpPage ? 'help' : null;
    const fromPanel = this.helpFromPanel;
    const switching = document.activeElement instanceof HTMLElement && document.activeElement.closest('.sw-lang') !== null;
    const inPause = switching && this.pauseMenu?.element.contains(document.activeElement);
    const awake = this.dock.isAwake;
    this.build();
    this.measure();
    if (page) {
      this.dock.open(page === 'panel' ? this.panel : this.helpPage, true);
      this.helpFromPanel = fromPanel;
    } else if (awake) this.dock.wake();
    if (this.resting) this.pauseMenu?.show(!switching);
    if (switching) {
      const holder = inPause ? this.pauseMenu?.element : this.dock.element;
      holder?.querySelector<HTMLElement>(`.sw-lang__option[data-language="${language}"]`)?.focus({ preventScroll: true });
    }
    this.updateTheme();
  }

  /**
   * Builds every part of the interface in the current language, replacing those of a previous build. The parts
   * share one context; its signal ends their listeners when the next build comes.
   */
  private build(): void {
    const { settings, actions, storage } = this;
    this.built?.abort();
    if (this.built) {
      this.toolRing.dispose();
      this.dock.dispose();
      this.pauseMenu?.dispose();
    }
    const built = (this.built = new AbortController());
    const language = this.languageNow;
    this.context = {
      root: this.element, settings, language, actions, signal: built.signal, storage,
      reducedMotion: () => this.calm.matches, text: (text) => pick(text, language), scale: () => this.scale,
      setLanguage: (next) => this.setLanguage(next),
    };
    this.element.lang = language;
    document.documentElement.lang = language;
    const definitions = (this.definitions = createDefinitions());
    this.toolRing = new ToolRing(this.context, definitions, () => { this.updateTheme(); this.sync(); });
    this.dock = new Dock(this.context, definitions, {
      keys: this.withKeys,
      toggle: (byKeyboard) => { if (this.isOpen) this.close(); else this.open(undefined, byKeyboard); },
      awake: () => this.updateTheme(),
    });
    this.panel = new Panel(this.context, this.createActions(), () => this.dock.fit(), (on) => {
      this.dock.element.classList.toggle('sw-dock--scrub', on);
      this.theme.hold(on);
    });
    this.helpPage = new HelpPage(this.context, this.own, () => this.closeHelp(), () => this.dock.fit());
    this.helpPage.setEntries(this.entries);
    this.notices = new Notices(this.context, () => this.updateTheme());
    this.stats = new Stats(this.context);
    this.debugMenu = new DebugMenu(this.context, (on) => { if (on) this.openDebug(); else this.closeDebug(); });
    if (this.debugCallbacks) this.debugMenu.attach(this.debugCallbacks);
    if (this.debugOpen) this.debugMenu.setOpen(true);
    this.element.replaceChildren(this.style, definitions, this.stats.element, this.debugMenu.badge, this.debugMenu.panel, this.dock.element, this.notices.element, this.toolRing.element);
    if (this.starting) {
      if (!this.startLeaving || !this.start) {
        this.start = new StartScreen(this.context, definitions);
        this.start.setProgress(this.progress.value, this.progress.label);
      }
      this.element.append(this.start.element);
    }
    if (this.camera) this.buildCamera(this.camera);
    if (this.play) this.buildPlay(this.play);
    if (this.troubleCause) this.buildTrouble(this.troubleCause.cause, this.troubleCause.detail);
    if (this.soundNote) this.notices.sound(true, this.soundNote.text);
    this.setInert(this.start !== null || this.trouble !== null);
    this.updateTheme();
  }

  // ------------------------------------------------------------------ start

  /** Progress of the start screen, 0..1, with a few words about the current step. */
  setProgress(value: number, label?: Text | string): void {
    this.progress = { value: Math.max(this.progress.value, value), label: label ?? this.progress.label };
    this.start?.setProgress(value, label);
  }

  /** Loading is done: uncovers the scene, invites to switch on the sound and shows the first-visit hint. */
  async enter(): Promise<void> {
    await this.warming;
    const start = this.start;
    if (start) {
      this.startLeaving = true;
      await start.leave();
      if (this.trouble) return;
      this.start = null;
      this.starting = this.startLeaving = false;
      this.setInert(false);
    }
    // Long enough for a first visitor to see where the button lives.
    this.dock.wake(7000);
    void this.welcome();
  }

  /**
   * Chrome compiles the shaders of a visual effect the first time it is drawn, on Windows for up to a
   * second in which the whole page stands still. Every kind of glass is therefore drawn once while the
   * opaque start screen still covers it, instead of at the first touch of the button.
   */
  private async warmUp(): Promise<void> {
    await nextFrame();
    if (!this.start || this.trouble || this.life.signal.aborted) return;
    const ring = this.toolRing.warm(WARM_TOOLS);
    const note = this.notices.warm();
    this.dock.open(this.panel);
    for (let i = 0; i < 5; i++) await nextFrame();
    if (this.dock.page === this.panel) {
      this.panel.leave();
      this.dock.open(this.helpPage);
    }
    for (let i = 0; i < 5; i++) await nextFrame();
    ring();
    note();
    if (this.dock.isOpen) this.dock.close();
  }

  private async welcome(): Promise<void> {
    const { settings, actions } = this.context;
    const waiting = (): boolean => !this.soundOn && settings.get('sound') && !this.life.signal.aborted;
    if (this.play && usualDevice() === 'mouse') {
      // Ego controls: the first click takes the mouse, and wakes the sound on the way.
      const away = (): boolean => !this.played && !this.life.signal.aborted;
      await wait(900);
      if (away()) this.invite(true, STRINGS.playClick);
      while (away()) await wait(250);
      this.invite(false);
      await wait(700);
    } else if (actions.enableSound && waiting()) {
      // A click during loading counts, the browser remembers it.
      if (navigator.userActivation?.hasBeenActive) this.requestSound();
      await wait(900);
      if (waiting()) this.invite(true);
      while (waiting()) await wait(250);
      this.invite(false);
      await wait(700);
    } else await wait(900);
    if (!this.life.signal.aborted && !this.trouble) await this.notices.hint(this.entries);
  }

  /** The invitation to click, kept here so that a new build of the interface shows it again. */
  private invite(on: boolean, text?: Text): void {
    this.soundNote = on ? { text } : null;
    this.notices.sound(on, text);
  }

  // ------------------------------------------------------------------ panel and help

  /** True while the settings or the help page are shown. */
  get isOpen(): boolean { return this.dock.isOpen; }

  /** Opens the settings, optionally at one group. With `focus` the keyboard moves into the panel. */
  open(group?: GroupId, focus = false): void {
    if (this.start || this.trouble) return;
    this.freeCursor();
    if (group) this.panel.openGroup(group);
    this.helpFromPanel = false;
    this.notices.dismissHint();
    this.dock.open(this.panel);
    if (focus) this.focusInto(this.panel.start);
    this.sync();
  }

  /** Closes settings and help. */
  close(): void {
    if (!this.isOpen) return;
    this.panel.leave();
    this.dock.close();
    if (this.element.contains(document.activeElement)) this.restoreFocus();
    this.settle();
  }

  // ------------------------------------------------------------------ ego controls and pause

  /**
   * Ego controls: the mouse is captured by the scene and given back with Escape. When it is free and nothing else
   * is open (settings, help, photo mode), the pause menu comes up and the app rests. Closing a panel with a click or
   * a key captures the mouse again at once; with Escape, which the browser does not count as such, it leads to the
   * pause menu.
   */
  attachPlay(hooks: PlayHooks): void {
    if (this.play) return;
    this.play = hooks;
    const { signal } = this.life;
    this.buildPlay(hooks);
    this.setInert(this.start !== null || this.trouble !== null);
    document.addEventListener('pointerlockchange', () => {
      const captured = hooks.captured();
      if (captured) this.played = true;
      else this.freedAt = performance.now();
      this.element.classList.toggle('sw-root--captured', captured);
      this.sync();
    }, { signal });
  }

  private buildPlay(hooks: PlayHooks): void {
    const { actions } = this;
    this.pauseMenu = new PauseMenu(this.context, this.definitions, {
      resume: () => hooks.capture(),
      settings: (byKeyboard) => this.open(undefined, byKeyboard),
      help: (byKeyboard) => this.openHelp(byKeyboard),
      photo: actions.photo && this.camera ? () => this.photoKey() : undefined,
      fullscreen: actions.fullscreen || document.fullscreenEnabled ? () => void this.toggleFullscreen() : undefined,
    }, () => this.updateTheme());
    this.element.insertBefore(this.pauseMenu.element, this.toolRing.element);
    this.element.append(h('div', { class: 'sw-camera__aim', 'aria-hidden': 'true' }));
  }

  /** The pause menu is up. */
  get isPaused(): boolean { return this.resting; }

  /** Shows or hides the pause menu as the state asks, and lets the app rest with it. */
  private sync(): void {
    const play = this.play;
    if (!play || !this.pauseMenu) return;
    const pause = this.played && !play.captured() && !this.start && !this.trouble && !this.isOpen && !this.debugOpen && !this.photoBar?.active && !this.toolRing.isOpen;
    if (pause === this.resting) return;
    this.resting = pause;
    if (pause) {
      this.setHidden(false);
      this.notices.dismissHint();
      this.pauseMenu.show();
    } else this.pauseMenu.hide();
    play.paused(pause);
  }

  /**
   * After a panel closed or the photo mode changed: back to the beach with the mouse captured, if this came from a
   * click or a key press (the browser allows it then); otherwise the pause menu.
   */
  private settle(): void {
    const play = this.play;
    if (!play) return;
    // The photo mode works with a free mouse: closing a panel over it leaves the mouse free.
    const free = !this.isOpen && !this.debugOpen && !this.start && !this.trouble && !this.photoBar?.active;
    if (free && this.played && !play.captured() && (navigator.userActivation?.isActive ?? true)) void play.capture().then(() => this.sync());
    this.sync();
  }

  openHelp(focus = false): void {
    if (this.start || this.trouble) return;
    this.freeCursor();
    this.helpFromPanel = this.dock.page === this.panel;
    if (this.helpFromPanel) this.panel.leave();
    this.notices.dismissHint();
    this.dock.open(this.helpPage);
    if (focus) this.focusInto(this.helpPage.start);
    this.sync();
  }

  /** Whoever opens a page needs to see it and to have a cursor. */
  private freeCursor(): void {
    this.setHidden(false);
    this.toolRing.close();
    if (document.pointerLockElement) document.exitPointerLock();
  }

  /** Back to the settings when the help was opened from there, otherwise closed. */
  closeHelp(): void {
    if (this.dock.page !== this.helpPage) return;
    const focused = this.helpPage.element.contains(document.activeElement);
    if (!this.helpFromPanel) { this.close(); return; }
    this.dock.open(this.panel);
    if (focused) this.panel.start.focus({ preventScroll: true });
  }

  /** Replaces the list of controls, for example after the keys were changed. */
  setHelp(entries: readonly HelpEntry[]): void {
    this.entries = entries;
    this.helpPage.setEntries(entries);
  }

  /** Removes the hint once the visitor obviously knows the controls. */
  dismissHint(): void { this.notices.dismissHint(); }

  private focusInto(target: HTMLElement): void {
    const active = document.activeElement as HTMLElement | null;
    if (!this.element.contains(active)) this.focusBefore = active;
    target.focus({ preventScroll: true });
  }

  private restoreFocus(): void {
    const target = this.focusBefore?.isConnected ? this.focusBefore : null;
    this.focusBefore = null;
    if (target && target !== document.body) target.focus({ preventScroll: true });
    else (document.activeElement as HTMLElement | null)?.blur();
  }

  // ------------------------------------------------------------------ picture, light, read-outs

  /**
   * Mean brightness of the displayed picture, best measured behind the panel: 0 black .. 1 white, gamma
   * encoded, a few times per second. Until the first call the glass guesses from the time of day.
   */
  setBackdropLuminance(value: number): void {
    this.ownLuminance = true;
    this.theme.setLuminance(value);
  }

  /**
   * Direction towards sun or moon as seen on the screen (x right, y up, any length) and its colour (0..255).
   * Without this call the light on the glass follows the time of day.
   */
  setLight(x: number, y: number, colour: Rgb = [255, 255, 255]): void {
    this.ownLight = true;
    this.theme.setLight(x, y, colour);
  }

  /** Feeds the read-out of the timings; while settings.stats is off it only keeps the values. The T key switches it. */
  setStats(frame: StatsFrame): void { this.stats.update(frame); }

  /** True while the tilde (~) debug menu is open. */
  get isDebugOpen(): boolean { return this.debugOpen; }

  attachDebug(callbacks: DebugCallbacks): void {
    this.debugCallbacks = callbacks;
    this.debugMenu.attach(callbacks);
  }

  setDebug(snapshot: DebugSnapshot): void { this.debugMenu.update(snapshot); }

  openDebug(): void {
    if (this.start || this.trouble || this.debugOpen) return;
    this.freeCursor();
    this.debugOpen = true;
    this.debugMenu.setOpen(true);
    this.sync();
  }

  closeDebug(): void {
    if (!this.debugOpen) return;
    this.debugOpen = false;
    this.debugMenu.setOpen(false);
    this.settle();
  }

  toggleDebug(): void {
    if (this.debugOpen) this.closeDebug();
    else this.openDebug();
  }

  toast(text: Text | string, options?: ToastOptions): void { this.notices.toast(text, options); }

  /** Light and veil only move while some glass is on the screen. */
  private updateTheme(): void { this.theme.setActive(this.dock.isAwake || this.toolRing.isOpen || this.notices.isShown || (this.pauseMenu?.isOpen ?? false)); }

  // ------------------------------------------------------------------ trouble

  /** Covers everything with an explanation. Pass the error itself or one of the known kinds. */
  showTrouble(cause: TroubleKind | Error | unknown, detail?: string): void {
    // The first reason is the useful one, follow-up errors only repeat it.
    if (this.trouble) return;
    this.toolRing.close();
    this.close();
    this.start?.element.remove();
    this.start = null;
    this.starting = false;
    this.troubleCause = { cause, detail };
    this.setInert(true);
    this.buildTrouble(cause, detail).focus({ preventScroll: true });
  }

  private buildTrouble(cause: TroubleKind | Error | unknown, detail?: string): HTMLElement {
    this.trouble = new TroubleScreen(this.context, troubleFor(cause), detail ?? (cause instanceof Error ? cause.message : undefined), (text) => this.toast(text, { icon: 'check' }));
    this.element.append(this.trouble.element);
    return this.trouble.element;
  }

  clearTrouble(): void {
    this.trouble?.element.remove();
    this.trouble = null;
    this.troubleCause = null;
    this.setInert(false);
  }

  // ------------------------------------------------------------------ hiding and photo

  get hidden(): boolean { return this.element.classList.contains('sw-root--hidden'); }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    if (on) this.close();
    this.element.classList.toggle('sw-root--hidden', on);
    if (!on) this.dock.wake();
  }

  /** Key H. The first time a note explains how to get the interface back. */
  async toggleHidden(): Promise<void> {
    if (this.hidden) { this.setHidden(false); return; }
    const { storage } = this.context;
    if (!storage?.getItem(HIDDEN_KEY)) {
      try { storage?.setItem(HIDDEN_KEY, '1'); } catch { /* private mode */ }
      this.close();
      this.toast(STRINGS.hidden, { duration: 2000 });
      await wait(2500);
    }
    this.setHidden(true);
  }

  /**
   * Gives the interface the camera of the photo mode: P and the camera button enter and leave it, the
   * shutter, Enter and takePhoto() take its picture.
   */
  attachCamera(mode: PhotoMode): void {
    if (this.camera) return;
    this.camera = mode;
    this.buildCamera(mode);
    this.life.signal.addEventListener('abort', mode.on((event) => {
      if (event !== 'mode') return;
      this.element.classList.toggle('sw-root--camera', mode.active);
      if (mode.active && this.isOpen) this.close();
      this.settle();
    }));
  }

  private buildCamera(mode: PhotoMode): void {
    this.photoBar = new PhotoBar(this.context, mode, () => this.takePhoto());
    this.element.append(this.photoBar.element);
  }

  /** Key P and the camera button: into the photo mode and out of it; without a camera the picture at once. */
  private photoKey(): void {
    if (this.photoBar && !this.start && !this.trouble) this.photoBar.toggle();
    else void this.takePhoto();
  }

  /** Key P without a camera, the shutter with one: clears the screen if needed, lets the app take the picture and saves it. */
  async takePhoto(): Promise<void> {
    const { photo } = this.context.actions;
    if (!photo || this.taking || this.start || this.trouble) return;
    this.taking = true;
    // The camera of the photo mode draws its picture away from the screen.
    const offscreen = this.photoBar?.active ?? false;
    if (!offscreen) this.element.classList.add('sw-root--photo');
    let failed = false;
    try {
      // One frame to apply the style, one more until the cleared screen has been shown.
      if (!offscreen) {
        await nextFrame();
        await nextFrame();
      }
      const blob = await photo();
      if (blob) save(blob);
    } catch (error) {
      failed = true;
      console.warn('[ui] photo', error);
    }
    this.element.classList.remove('sw-root--photo');
    this.taking = false;
    if (!failed) this.flash();
    if (!this.hidden) this.toast(failed ? STRINGS.photoFailed : STRINGS.photoSaved, { icon: failed ? 'alert' : 'photo' });
  }

  private flash(): void {
    if (this.context.reducedMotion()) return;
    const flash = h('div', { class: 'sw-flash' });
    this.element.append(flash);
    flash.addEventListener('animationend', () => flash.remove());
  }

  // ------------------------------------------------------------------ actions

  private createActions(): PanelAction[] {
    const { actions } = this.context;
    const say = (text: Text) => (): string => this.context.text(text);
    const list: PanelAction[] = [];
    if (actions.photo) list.push({ id: 'photo', icon: 'photo', label: () => this.context.text(this.camera ? STRINGS.photoMode : STRINGS.photo), key: 'P', run: () => this.photoKey() });
    if (actions.fullscreen || document.fullscreenEnabled) {
      list.push({ id: 'fullscreen', icon: 'fullscreen', label: () => this.context.text(document.fullscreenElement ? STRINGS.leaveFullscreen : STRINGS.fullscreen), run: () => void this.toggleFullscreen() });
    }
    if (actions.resetBeach) list.push({ id: 'reset', icon: 'reset', label: () => this.context.text(this.isArmed ? STRINGS.resetConfirm : STRINGS.reset), run: (button) => void this.resetBeach(button) });
    list.push({ id: 'hide', icon: 'hide', label: say(STRINGS.hide), key: 'H', run: () => void this.toggleHidden() });
    list.push({ id: 'help', icon: 'help', label: say(STRINGS.help), run: (button) => this.openHelp(button.matches(':focus-visible')) });
    return list;
  }

  private get isArmed(): boolean { return performance.now() < this.armedUntil; }

  /** Asks once on the button itself, because holes and stones cannot be brought back. */
  private async resetBeach(button: HTMLButtonElement): Promise<void> {
    const { tooltip } = this.panel;
    const disarm = (): void => {
      this.armedUntil = 0;
      button.classList.remove('sw-action--armed');
      tooltip.hide();
    };
    if (!this.isArmed) {
      this.armedUntil = performance.now() + ARMED;
      button.classList.add('sw-action--armed');
      tooltip.show(button);
      setTimeout(() => { if (this.armedUntil && !this.isArmed) disarm(); }, ARMED + 20);
      return;
    }
    disarm();
    await this.context.actions.resetBeach?.();
    this.toast(STRINGS.resetDone, { icon: 'check' });
  }

  private async toggleFullscreen(): Promise<void> {
    const on = !document.fullscreenElement;
    try {
      if (this.context.actions.fullscreen) await this.context.actions.fullscreen(on);
      else if (on) await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      else await document.exitFullscreen();
    } catch { this.toast(STRINGS.fullscreenFailed, { icon: 'alert' }); }
  }

  private showFullscreen(): void {
    const on = Boolean(document.fullscreenElement);
    this.panel.updateAction('fullscreen', on ? 'leaveFullscreen' : 'fullscreen', this.context.text(on ? STRINGS.leaveFullscreen : STRINGS.fullscreen));
  }

  // ------------------------------------------------------------------ sound

  /** Browsers start sound only inside a gesture. The first one anywhere on the page does it, without a dialogue. */
  private listenForSound(): void {
    const { actions, settings } = this;
    const { signal } = this.life;
    if (!actions.enableSound) return;
    const listening = new AbortController();
    signal.addEventListener('abort', () => listening.abort());
    const attempt = (): void => {
      if (this.soundOn) { listening.abort(); return; }
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      if (settings.get('sound')) this.requestSound();
    };
    for (const type of ['pointerdown', 'pointerup', 'keydown', 'click'] as const) addEventListener(type, attempt, { capture: true, passive: true, signal: listening.signal });
    signal.addEventListener('abort', settings.on('sound', attempt));
  }

  /** One request at a time: a click brings pointerdown, pointerup and click, and the answer may take a moment. */
  private requestSound(): void {
    if (this.soundAsked) return;
    this.soundAsked = true;
    const answer = this.context.actions.enableSound?.();
    Promise.resolve(answer).then((ok) => {
      this.soundAsked = false;
      if (ok !== false) this.soundOn = true;
    }, () => { this.soundAsked = false; /* asked again with the next gesture */ });
  }

  // ------------------------------------------------------------------ events

  /** True when the event happened on the interface. The scene can use it to stay out of the way. */
  owns(event: Event): boolean { return event.composedPath().includes(this.element); }

  /** Keeps the events of interface and scene apart. */
  private isolate(): void {
    const { signal } = this.life;
    const stop = (event: Event): void => event.stopPropagation();
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'auxclick', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel'] as const) {
      this.element.addEventListener(type, stop, { signal, passive: true });
    }
    for (const type of ['contextmenu', 'dragstart'] as const) this.element.addEventListener(type, (event) => { event.preventDefault(); event.stopPropagation(); }, { signal });
    // Keys that work a focused control stay here. Everything else, W A S D for example, still reaches the scene.
    this.element.addEventListener('keydown', (event) => { if (['Tab', 'Enter', ' '].includes(event.key)) event.stopPropagation(); }, { signal });

    // A drag that began in the scene passes under the interface. Touches do not need this, every finger keeps its own target.
    const hold = (on: boolean): void => {
      if (on === this.sceneHeld) return;
      this.sceneHeld = on;
      this.element.style.setProperty('--sw-hit', on ? 'none' : 'auto');
    };
    const options = { signal, capture: true, passive: true };
    addEventListener('pointerdown', (event) => { if (event.pointerType !== 'touch' && !this.owns(event)) hold(true); }, options);
    for (const type of ['pointerup', 'pointercancel', 'pointermove'] as const) addEventListener(type, (event) => { if (this.sceneHeld && event.buttons === 0) hold(false); }, options);
    addEventListener('blur', () => hold(false), { signal });
  }

  private shortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || this.start || this.trouble) return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return;
    // An Escape that gave the captured mouse back has done its work: it does not also leave the photo mode.
    if (event.code === 'Escape' && this.play && (this.play.captured() || performance.now() - this.freedAt < ESCAPE_FREED)) return;
    // Physical keys, as in the input map: the same place on every keyboard layout.
    if (event.code === 'Backquote' || event.key === '~' || event.key === '`') {
      this.toggleDebug();
      event.preventDefault();
      return;
    }
    switch (event.code) {
      case 'KeyH': void this.toggleHidden(); break;
      case 'KeyP': this.photoKey(); break;
      case 'KeyX': if (this.isOpen) this.close(); else this.open(undefined, true); break;
      case 'KeyT': this.settings.set('stats', !this.settings.get('stats')); break;
      case 'KeyV': {
        const on = !this.settings.get('cursor');
        this.settings.set('cursor', on);
        if (!on) this.toast(STRINGS.cursorOff);
        break;
      }
      case 'Escape':
        if (this.debugOpen) this.closeDebug();
        else if (this.hidden) this.setHidden(false);
        else if (this.dock.page === this.helpPage) this.closeHelp();
        else if (this.isOpen) this.close();
        else if (this.photoBar?.active) this.photoBar.back();
        else return;
        break;
      default: return;
    }
    event.preventDefault();
  }

  private setInert(on: boolean): void {
    for (const part of [this.dock.element, this.toolRing.element, this.pauseMenu?.element]) if (part) part.inert = on;
  }

  /** The only place that reads the layout while nothing is open, once per resize. */
  private measure(): void {
    const { innerWidth: width, innerHeight: height } = window;
    // A 4K screen without system scaling would leave the panel tiny. Quarter steps keep the rows on whole pixels.
    const room = Math.min(width / 1920, height / 1080);
    this.scale = room < 1.5 ? 1 : room < 1.9 ? 1.25 : room < 2.6 ? 1.5 : 2;
    this.element.style.setProperty('--sw-scale', String(this.scale));
    const margin = matchMedia('(pointer: coarse)').matches ? 12 : 16;
    this.element.style.setProperty('--sw-max-height', `${Math.round(height / this.scale - margin * 2)}px`);
    this.dock.measure();
    this.panel.resized();
    this.helpPage.resized();
    this.dock.fit();
  }

  dispose(): void {
    this.life.abort();
    this.toolRing.dispose();
    this.dock.dispose();
    this.pauseMenu?.dispose();
    this.element.remove();
  }
}

function save(blob: Blob): void {
  const now = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  const name = `swash-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.png`;
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export { troubleFor };
export type { RingRequest, RingTool } from './ring.ts';
export type { DebugCallbacks, DebugSnapshot } from './debug.ts';
export type { HelpEntry, Language, StatsFrame, ToastOptions, TroubleKind, UiActions };
