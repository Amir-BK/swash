/** Turns key and pointer tokens of the input map into readable key caps. */
import type { IconName } from './icons.ts';
import type { Language } from './types.ts';

export interface KeyCap {
  /** Letters on the cap. Empty when the icon says it all. */
  text: string;
  icon?: IconName;
  /** Full name for screen readers and tooltips. */
  title: string;
}

type Entry = { de: string; en: string; icon?: IconName };
const both = (text: string, icon?: IconName): Entry => ({ de: text, en: text, icon });

const NAMES: Record<string, Entry> = {
  space: { de: 'Leertaste', en: 'Space' },
  shift: { de: 'Umschalt', en: 'Shift' },
  control: { de: 'Strg', en: 'Ctrl' },
  alt: both('Alt'),
  meta: { de: 'Win', en: 'Win' },
  tab: both('Tab'),
  escape: both('Esc'),
  enter: { de: 'Eingabe', en: 'Enter' },
  backspace: { de: 'Rück', en: 'Backspace' },
  delete: { de: 'Entf', en: 'Delete' },
  home: { de: 'Pos1', en: 'Home' },
  end: { de: 'Ende', en: 'End' },
  pageup: { de: 'Bild auf', en: 'Page up' },
  pagedown: { de: 'Bild ab', en: 'Page down' },
  arrowup: { de: 'Pfeil nach oben', en: 'Up arrow', icon: 'arrowUp' },
  arrowdown: { de: 'Pfeil nach unten', en: 'Down arrow', icon: 'arrowDown' },
  arrowleft: { de: 'Pfeil nach links', en: 'Left arrow', icon: 'arrowLeft' },
  arrowright: { de: 'Pfeil nach rechts', en: 'Right arrow', icon: 'arrowRight' },
  mouseleft: { de: 'Linke Maustaste', en: 'Left mouse button', icon: 'mouseLeft' },
  mouseright: { de: 'Rechte Maustaste', en: 'Right mouse button', icon: 'mouseRight' },
  wheel: { de: 'Mausrad', en: 'Mouse wheel', icon: 'mouseWheel' },
  mousemove: { de: 'Maus bewegen', en: 'Move the mouse', icon: 'mouseMove' },
  touch: { de: 'Tippen', en: 'Tap', icon: 'touch' },
  bracketleft: { de: 'Ü', en: '[' },
  bracketright: { de: '+', en: ']' },
  slash: { de: '-', en: '/' },
  minus: { de: 'ß', en: '-' },
  equal: { de: '´', en: '=' },
  comma: both(','),
  period: both('.'),
  backquote: { de: '^', en: '~' },
  numpadadd: both('Num +'),
  numpadsubtract: both('Num −'),
};

const ALIASES: Record<string, string> = {
  ' ': 'space', spacebar: 'space', leertaste: 'space',
  shiftleft: 'shift', shiftright: 'shift', umschalt: 'shift',
  ctrl: 'control', controlleft: 'control', controlright: 'control', strg: 'control',
  altleft: 'alt', altright: 'alt', metaleft: 'meta', metaright: 'meta',
  esc: 'escape', return: 'enter', numpadenter: 'enter', del: 'delete',
  up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright',
  lmb: 'mouseleft', mouse0: 'mouseleft', leftmouse: 'mouseleft', mouse: 'mouseleft', click: 'mouseleft', mousebutton0: 'mouseleft',
  rmb: 'mouseright', mouse2: 'mouseright', rightmouse: 'mouseright', mousebutton2: 'mouseright',
  mmb: 'wheel', mouse1: 'wheel', mousemiddle: 'wheel', mousewheel: 'wheel', scroll: 'wheel',
  mousemovement: 'mousemove', tap: 'touch',
};

/** Characters behind physical key codes, so that KeyZ reads "Y" on a German keyboard. Chromium only. */
let layout: ReadonlyMap<string, string> | null = null;
let layoutRequest: Promise<void> | null = null;
export function loadKeyboardLayout(): Promise<void> {
  layoutRequest ??= (async () => {
    try {
      const keyboard = (navigator as { keyboard?: { getLayoutMap(): Promise<ReadonlyMap<string, string>> } }).keyboard;
      layout = (await keyboard?.getLayoutMap()) ?? null;
    } catch { /* blocked in frames: the codes read well enough */ }
  })();
  return layoutRequest;
}

function single(token: string, language: Language): KeyCap {
  const own = layout?.get(token);
  if (own?.trim()) return { text: own.toUpperCase(), title: own.toUpperCase() };
  const lower = token.toLowerCase();
  const compact = lower.length > 1 ? lower.replace(/[\s_-]+/g, '') : lower;
  const entry = NAMES[ALIASES[compact] ?? ALIASES[lower] ?? compact];
  if (entry) return { text: entry.icon ? '' : entry[language], icon: entry.icon, title: entry[language] };
  const letter = /^(?:Key([A-Z])|Digit(\d)|Numpad(\d))$/.exec(token);
  let text = letter?.[1] ?? letter?.[2] ?? letter?.[3] ?? token;
  // German boards swap these two.
  if (letter?.[1] && language === 'de') text = { Y: 'Z', Z: 'Y' }[letter[1]] ?? text;
  if (text.length === 1) text = text.toUpperCase();
  return { text, title: text };
}

/** A token may combine keys with a plus sign, such as "Shift+KeyW". */
export function keyCaps(token: string, language: Language): KeyCap[] {
  const parts = token.length > 1 ? token.split('+').map((p) => p.trim()).filter(Boolean) : [token];
  return parts.map((part) => single(part, language));
}
