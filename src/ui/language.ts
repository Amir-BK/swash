import type { RangeDef, Text } from '../app/settings.ts';
import type { Language } from './types.ts';

const LANGUAGE_KEY = 'swash.language';

/** The languages of the interface, in the order of the switch. */
export const LANGUAGES: readonly { id: Language; short: string; name: string }[] = [
  { id: 'en', short: 'EN', name: 'English' },
  { id: 'de', short: 'DE', name: 'Deutsch' },
];

/** English, unless the visitor chose another language before (rememberLanguage). The browser's language does not decide. */
export function savedLanguage(storage: Storage | null): Language {
  try { return storage?.getItem(LANGUAGE_KEY) === 'de' ? 'de' : 'en'; } catch { return 'en'; }
}

export function rememberLanguage(storage: Storage | null, language: Language): void {
  try { storage?.setItem(LANGUAGE_KEY, language); } catch { /* private mode */ }
}

export const pick = (text: Text | string, language: Language): string => (typeof text === 'string' ? text : text[language]);

const NARROW_SPACE = ' ';
const MINUS = '−';

const decimals = (step: number): number => Math.min(4, (String(step).split('.')[1] ?? '').length);

export interface Readout { number: string; unit: string }

/** Value of a range setting the way it is written in the given language. Plain 0..1 factors read as percent. */
export function readout(def: RangeDef, value: number, language: Language): Readout {
  let number: string;
  let unit = def.unit ?? '';
  if (def.unit === 'min/s' && value === 0) return { number: pick(STRINGS.off, language), unit: '' };
  if (def.format) {
    number = def.format(value);
    const tail = /^(.*\d)\s*(%)$/.exec(number);
    if (tail) { number = tail[1]; unit = tail[2]; }
  } else if (!def.unit && def.max <= 3) {
    number = String(Math.round(value * 100));
    unit = '%';
  } else number = value.toFixed(decimals(def.step));
  if (language === 'de') number = number.replace(/(\d)\.(\d)/g, '$1,$2');
  number = number.replace(/^-/, MINUS);
  if (/^[−+]0([.,]0+)?$/.test(number)) number = number.slice(1);
  const attached = unit === '' || unit === '°' || (unit === '%' && language === 'en');
  return { number, unit: attached ? unit : NARROW_SPACE + unit };
}

/** Rounds to the grid of a setting without floating point dust. */
export function quantize(def: RangeDef, value: number): number {
  const steps = Math.round((value - def.min) / def.step);
  const rounded = Number((def.min + steps * def.step).toFixed(6));
  return Math.min(def.max, Math.max(def.min, rounded));
}

/** Every sentence of the interface that does not come from the settings table. */
export const STRINGS = {
  settings: { de: 'Einstellungen', en: 'Settings' },
  closeSettings: { de: 'Einstellungen schließen', en: 'Close settings' },
  close: { de: 'Schließen', en: 'Close' },
  moods: { de: 'Stimmungen', en: 'Moods' },
  ownMood: { de: 'Eigene Stimmung', en: 'Your own mood' },
  more: { de: 'Mehr', en: 'More' },
  less: { de: 'Weniger', en: 'Less' },
  on: { de: 'an', en: 'on' },
  off: { de: 'aus', en: 'off' },
  back: { de: 'Zurück', en: 'Back' },

  photo: { de: 'Foto', en: 'Photo' },
  photoSaved: { de: 'Foto gespeichert', en: 'Photo saved' },
  photoFailed: { de: 'Das Foto konnte nicht gespeichert werden.', en: 'The photo could not be saved.' },
  fullscreen: { de: 'Vollbild', en: 'Full screen' },
  leaveFullscreen: { de: 'Vollbild verlassen', en: 'Leave full screen' },
  fullscreenFailed: { de: 'Der Browser erlaubt hier kein Vollbild.', en: 'The browser does not allow full screen here.' },
  reset: { de: 'Strand zurücksetzen', en: 'Reset beach' },
  resetConfirm: { de: 'Alle Spuren löschen? Noch einmal drücken', en: 'Clear all traces? Press again' },
  resetDone: { de: 'Strand zurückgesetzt', en: 'Beach reset' },
  help: { de: 'Hilfe', en: 'Help' },
  byMouse: { de: 'Maus und Tastatur', en: 'Mouse and keyboard' },
  byTouch: { de: 'Touch', en: 'Touch' },
  byGamepad: { de: 'Gamepad', en: 'Gamepad' },
  stepBack: { de: 'Pause, gibt die Maus frei; schließt, was offen ist', en: 'Pause, frees the mouse; closes what is open' },
  language: { de: 'Sprache', en: 'Language' },
  pause: { de: 'Pause', en: 'Paused' },
  resume: { de: 'Weiter', en: 'Carry on' },
  resumeAgain: { de: 'Der Browser gibt die Maus erst nach einem Moment wieder her. Bitte noch einmal klicken.', en: 'The browser hands the mouse back only after a moment. Please click once more.' },
  pauseHint: { de: 'Ein Klick ins Bild geht weiter. Esc gibt die Maus frei.', en: 'A click into the picture carries on. Esc frees the mouse.' },
  controls: { de: 'Steuerung', en: 'Controls' },
  photoMode: { de: 'Fotomodus', en: 'Photo mode' },
  playClick: { de: 'Klicken, um loszulegen', en: 'Click to start' },
  hide: { de: 'Oberfläche ausblenden', en: 'Hide interface' },
  hidden: { de: 'H blendet die Oberfläche wieder ein.', en: 'H brings the interface back.' },
  stats: { de: 'Messwerte ein und aus', en: 'Timings on and off' },
  debug: { de: 'Debug-Menü ein und aus', en: 'Debug menu on and off' },
  cursor: { de: 'Cursor ein und aus', en: 'Cursor on and off' },
  cursorOff: { de: 'Cursor ausgeblendet. V zeigt ihn wieder.', en: 'Cursor hidden. V brings it back.' },

  tools: { de: 'Werkzeuge', en: 'Tools' },
  loading: { de: 'Swash wird geladen', en: 'Loading Swash' },
  soundClick: { de: 'Klicken, um das Meer zu hören', en: 'Click to hear the sea' },
  soundTouch: { de: 'Tippen, um das Meer zu hören', en: 'Tap to hear the sea' },

  night: { de: 'Nacht', en: 'night' },
  dawn: { de: 'Morgendämmerung', en: 'dawn' },
  day: { de: 'Tag', en: 'day' },
  dusk: { de: 'Abenddämmerung', en: 'dusk' },

  reload: { de: 'Neu laden', en: 'Reload' },
  copyLink: { de: 'Adresse kopieren', en: 'Copy address' },
  linkCopied: { de: 'Adresse kopiert', en: 'Address copied' },
} satisfies Record<string, Text>;
