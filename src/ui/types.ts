import type { Settings, Text } from '../app/settings.ts';

export type Language = 'de' | 'en';

/** One line of the input map. INPUT_MAP of src/app/controls/bindings.ts fits as it is. */
export interface HelpEntry {
  action: string;
  label: Text;
  /** Key and pointer tokens such as 'KeyW', 'Space', 'MouseRight', 'Wheel' or 'Shift+KeyW', see keys.ts. */
  keys: readonly string[];
  /** Entries of one group stand together. */
  group?: string;
  /** What to do with the mouse, for example { de: 'Rechte Maustaste ziehen', en: 'Drag with right button' }. */
  mouse?: Text;
  /** What to do on a touch screen. */
  touch?: Text;
  /** Name of the button or stick of a gamepad. */
  gamepad?: string;
  /** Works as well but is not listed. */
  minor?: boolean;
  /** Marks the controls for the first-visit hint. Without any mark look, walk and use are taken. */
  essential?: boolean;
}

export type HelpDevice = 'mouse' | 'touch' | 'gamepad';

/** Everything the UI asks the app to do. Every callback is optional, its button disappears without it. */
export interface UiActions {
  /**
   * Called after the whole UI has left the screen. Return the PNG and the UI saves it,
   * or save it yourself and return nothing.
   */
  photo?: () => Promise<Blob | void> | Blob | void;
  /** Put sand, water and stones back to the beginning. */
  resetBeach?: () => Promise<void> | void;
  /**
   * Runs inside the first click, touch or key press, where browsers allow sound to start.
   * Return false when it did not work, then the next gesture tries again. While a returned
   * promise is pending no further gesture asks.
   */
  enableSound?: () => Promise<boolean | void> | boolean | void;
  /** Replaces the built-in full screen switch. */
  fullscreen?: (on: boolean) => Promise<void> | void;
  /** Replaces location.reload() on the error screens. */
  reload?: () => void;
}

/** What the parts of the UI share. */
export interface UiContext {
  readonly root: HTMLElement;
  readonly settings: Settings;
  readonly language: Language;
  readonly actions: UiActions;
  /** Ends every listener of the UI. */
  readonly signal: AbortSignal;
  readonly storage: Storage | null;
  readonly reducedMotion: () => boolean;
  text(value: Text | string): string;
  /** Viewport pixels per UI pixel, above 1 on very large screens. */
  scale(): number;
  /** Switches the whole interface to another language and remembers the choice. */
  setLanguage(language: Language): void;
}
