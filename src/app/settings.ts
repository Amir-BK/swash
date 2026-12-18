import { SCENES } from '../world/scenes/index.ts';

/**
 * All user settings in one typed table. The panel is generated from it, modules
 * subscribe to the keys they need, and values survive a reload.
 */
export type Text = { de: string; en: string };

interface Base<T> { group: GroupId; label: Text; hint?: Text; value: T; /** Only shown in the extended view. */ advanced?: boolean }
export interface RangeDef extends Base<number> { kind: 'range'; min: number; max: number; step: number; unit?: string; /** Custom read-out, for example a clock time. */ format?: (v: number) => string }
export interface ToggleDef extends Base<boolean> { kind: 'toggle' }
export interface ChoiceDef extends Base<string> { kind: 'choice'; options: { id: string; label: Text }[] }
export type SettingDef = RangeDef | ToggleDef | ChoiceDef;

export type GroupId = 'place' | 'light' | 'sea' | 'water' | 'sound' | 'view' | 'graphics';
export const GROUPS: { id: GroupId; label: Text }[] = [
  { id: 'place', label: { de: 'Ort', en: 'Place' } },
  { id: 'light', label: { de: 'Licht', en: 'Light' } },
  { id: 'sea', label: { de: 'Meer', en: 'Sea' } },
  { id: 'water', label: { de: 'Wasser', en: 'Water' } },
  { id: 'sound', label: { de: 'Klang', en: 'Sound' } },
  { id: 'view', label: { de: 'Steuerung', en: 'Controls' } },
  { id: 'graphics', label: { de: 'Grafik', en: 'Graphics' } },
];

const clock = (h: number): string => `${String(Math.floor(h) % 24).padStart(2, '0')}:${String(Math.floor((h % 1) * 60 + 1e-6)).padStart(2, '0')}`;
const signed = (v: number): string => (v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1));

export const SETTINGS = {
  // The place, see world/scenes. Choosing another loads the page anew for it (main.ts).
  scene: { kind: 'choice', group: 'place', label: { de: 'Ort', en: 'Place' }, hint: { de: 'Lädt die Seite neu für den anderen Ort', en: 'Loads the page anew for the other place' }, value: 'beach',
    options: SCENES.map((s) => ({ id: s.id, label: s.name })) } as ChoiceDef,
  time: { kind: 'range', group: 'light', label: { de: 'Uhrzeit', en: 'Time of day' }, value: 17.5, min: 0, max: 24, step: 0.05, format: clock } as RangeDef,
  timelapse: { kind: 'range', group: 'light', label: { de: 'Zeitraffer', en: 'Time lapse' }, value: 0, min: 0, max: 60, step: 1, unit: 'min/s', advanced: true } as RangeDef,
  haze: { kind: 'range', group: 'light', label: { de: 'Dunst', en: 'Haze' }, value: 0.2, min: 0, max: 1, step: 0.01 } as RangeDef,
  clouds: { kind: 'range', group: 'light', label: { de: 'Schleierwolken', en: 'Cirrus' }, value: 0.1, min: 0, max: 1, step: 0.01 } as RangeDef,
  // Cloud formations around the place, see render/sky/formations.ts (WEATHERS).
  weather: { kind: 'choice', group: 'light', label: { de: 'Wetter', en: 'Weather' }, value: 'towers', options: [
    { id: 'clear', label: { de: 'Klar', en: 'Clear' } }, { id: 'fair', label: { de: 'Heiter', en: 'Fair' } },
    { id: 'towers', label: { de: 'Quelltürme', en: 'Towers' } }, { id: 'squall', label: { de: 'Böenfront', en: 'Squall' } },
    { id: 'storm', label: { de: 'Gewitter', en: 'Storm' } },
  ] } as ChoiceDef,
  exposure: { kind: 'range', group: 'light', label: { de: 'Belichtung', en: 'Exposure' }, value: 0, min: -2, max: 2, step: 0.1, unit: 'EV', format: signed, advanced: true } as RangeDef,

  swellHeight: { kind: 'range', group: 'sea', label: { de: 'Wellenhöhe', en: 'Wave height' }, value: 0.42, min: 0, max: 1.25, step: 0.01, unit: 'm' } as RangeDef,
  swellPeriod: { kind: 'range', group: 'sea', label: { de: 'Wellenabstand', en: 'Wave period' }, value: 7.7, min: 4, max: 10, step: 0.1, unit: 's' } as RangeDef,
  swellAngle: { kind: 'range', group: 'sea', label: { de: 'Wellenrichtung', en: 'Wave direction' }, value: -9, min: -40, max: 40, step: 1, unit: '°', advanced: true } as RangeDef,
  wind: { kind: 'range', group: 'sea', label: { de: 'Wind', en: 'Wind' }, value: 3.2, min: 0, max: 24, step: 0.1, unit: 'm/s' } as RangeDef,
  windAngle: { kind: 'range', group: 'sea', label: { de: 'Windrichtung', en: 'Wind direction' }, value: 60, min: 0, max: 360, step: 5, unit: '°', advanced: true } as RangeDef,
  tide: { kind: 'range', group: 'sea', label: { de: 'Wasserstand', en: 'Tide' }, value: 0, min: -0.5, max: 0.5, step: 0.01, unit: 'm', format: (v: number) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)) } as RangeDef,

  clarity: { kind: 'range', group: 'water', label: { de: 'Klarheit', en: 'Clarity' }, value: 0.7, min: 0, max: 1, step: 0.01 } as RangeDef,
  tint: { kind: 'choice', group: 'water', label: { de: 'Farbe', en: 'Colour' }, value: 'lagoon', options: [
    { id: 'lagoon', label: { de: 'Lagune', en: 'Lagoon' } }, { id: 'atlantic', label: { de: 'Atlantik', en: 'Atlantic' } }, { id: 'emerald', label: { de: 'Smaragd', en: 'Emerald' } },
  ] } as ChoiceDef,
  foam: { kind: 'range', group: 'water', label: { de: 'Schaum', en: 'Foam' }, value: 1, min: 0, max: 2, step: 0.01 } as RangeDef,
  caustics: { kind: 'range', group: 'water', label: { de: 'Lichtspiel am Grund', en: 'Caustics' }, value: 1, min: 0, max: 2, step: 0.01, advanced: true } as RangeDef,

  volume: { kind: 'range', group: 'sound', label: { de: 'Lautstärke', en: 'Volume' }, value: 0.7, min: 0, max: 1, step: 0.01 } as RangeDef,
  sound: { kind: 'toggle', group: 'sound', label: { de: 'Ton an', en: 'Sound on' }, value: true } as ToggleDef,

  fov: { kind: 'range', group: 'view', label: { de: 'Blickwinkel', en: 'Field of view' }, value: 60, min: 30, max: 90, step: 1, unit: '°' } as RangeDef,
  sensitivity: { kind: 'range', group: 'view', label: { de: 'Umsehen', en: 'Look speed' }, value: 1, min: 0.3, max: 3, step: 0.05 } as RangeDef,
  cursor: { kind: 'toggle', group: 'view', label: { de: 'Cursor zeigen', en: 'Show cursor' }, hint: { de: 'Ring, Bögen und Punkt der Hände im Bild. Auch mit der Taste V', en: 'The ring, arcs and dot of the hands in the picture. Also with the V key' }, value: true } as ToggleDef,
  // Arms without limit, see src/physics/Carry.ts (godFeel, godThrow).
  god: { kind: 'toggle', group: 'view', label: { de: 'Gottmodus', en: 'God mode' }, hint: { de: 'Unendlich stark: jeder lose Stein lässt sich heben, tragen und werfen, egal wie schwer. Steine holt die Taste B herbei', en: 'Endless strength: lift, carry and throw any loose stone, however heavy. The B key brings stones' }, value: false } as ToggleDef,
  invertY: { kind: 'toggle', group: 'view', label: { de: 'Y-Achse umkehren', en: 'Invert Y' }, value: false, advanced: true } as ToggleDef,
  sway: { kind: 'range', group: 'view', label: { de: 'Schrittbewegung', en: 'Head sway' }, value: 0.5, min: 0, max: 1, step: 0.05, advanced: true } as RangeDef,

  quality: { kind: 'choice', group: 'graphics', label: { de: 'Qualität', en: 'Quality' }, hint: { de: 'Gilt ab dem nächsten Laden der Seite', en: 'Takes effect the next time the page loads' }, value: 'auto', options: [
    { id: 'auto', label: { de: 'Auto', en: 'Auto' } }, { id: 'low', label: { de: 'Niedrig', en: 'Low' } }, { id: 'medium', label: { de: 'Mittel', en: 'Medium' } },
    { id: 'high', label: { de: 'Hoch', en: 'High' } }, { id: 'ultra', label: { de: 'Ultra', en: 'Ultra' } },
  ] } as ChoiceDef,
  resolution: { kind: 'range', group: 'graphics', label: { de: 'Auflösung', en: 'Resolution' }, value: 1, min: 0.4, max: 1, step: 0.05, format: (v: number) => `${Math.round(v * 100)} %` } as RangeDef,
  // Contrast adaptive sharpening after the temporal anti-aliasing, see docs/notes/sharpening.md. 0 skips the pass.
  sharpen: { kind: 'range', group: 'graphics', label: { de: 'Schärfe', en: 'Sharpness' }, hint: { de: 'Schärft das Bild nach der Kantenglättung, je nach Kontrast, auch Fotos. 0 % schaltet es ab.', en: 'Sharpens the picture after the anti-aliasing, by local contrast, photos included. 0 % turns it off.' }, value: 0.75, min: 0, max: 1, step: 0.05, format: (v: number) => `${Math.round(v * 100)} %` } as RangeDef,
  dynamicResolution: { kind: 'toggle', group: 'graphics', label: { de: 'Auflösung anpassen', en: 'Adapt resolution' }, hint: { de: 'Senkt die Auflösung in Stufen bis 75 %, wenn die Ziel-Bildrate auf Dauer nicht zu halten ist, und hebt sie wieder, sobald Luft ist.', en: 'Lowers the resolution in steps down to 75 % while the target frame rate cannot be held, and raises it again once there is room.' }, value: true, advanced: true } as ToggleDef,
  // What the adaptive resolution holds, see src/app/resolution.ts. Above the display's own rate that rate counts.
  fpsTarget: { kind: 'choice', group: 'graphics', label: { de: 'Ziel-Bildrate', en: 'Target frame rate' }, hint: { de: 'Bilder pro Sekunde, die die angepasste Auflösung hält. Monitor: so viele, wie der Bildschirm zeigt.', en: 'Frames per second that the adapted resolution holds. Display: as many as the screen shows.' }, value: '60', advanced: true, options: [
    { id: '30', label: { de: '30', en: '30' } }, { id: '60', label: { de: '60', en: '60' } }, { id: '90', label: { de: '90', en: '90' } },
    { id: '120', label: { de: '120', en: '120' } }, { id: 'display', label: { de: 'Monitor', en: 'Display' } },
  ] } as ChoiceDef,
  bloom: { kind: 'range', group: 'graphics', label: { de: 'Überstrahlung', en: 'Bloom' }, value: 1, min: 0, max: 2, step: 0.05, advanced: true } as RangeDef,
  stats: { kind: 'toggle', group: 'graphics', label: { de: 'Messwerte zeigen', en: 'Show timings' }, hint: { de: 'Auch mit der Taste T', en: 'Also with the T key' }, value: false, advanced: true } as ToggleDef,
};

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue<K extends SettingKey> = (typeof SETTINGS)[K]['value'];
export type Values = { [K in SettingKey]: SettingValue<K> };

/** Named moods, applied on top of the current values. */
export const PRESETS: { id: string; label: Text; values: Partial<Values> }[] = [
  { id: 'evening', label: { de: 'Goldene Stunde', en: 'Golden hour' }, values: { time: 17.5, haze: 0.2, clouds: 0.1, weather: 'towers', swellHeight: 0.42, swellPeriod: 7.7, wind: 3.2 } },
  { id: 'morning', label: { de: 'Stiller Morgen', en: 'Still morning' }, values: { time: 7.6, haze: 0.5, clouds: 0.2, weather: 'fair', swellHeight: 0.16, swellPeriod: 5.5, wind: 1.5 } },
  { id: 'noon', label: { de: 'Mittagsruhe', en: 'Midday calm' }, values: { time: 12.5, haze: 0.15, clouds: 0.05, weather: 'fair', swellHeight: 0.26, swellPeriod: 5.5, wind: 3 } },
  { id: 'surf', label: { de: 'Brandung', en: 'Surf' }, values: { time: 16.4, haze: 0.45, clouds: 0.5, weather: 'squall', swellHeight: 0.8, swellPeriod: 8, wind: 9 } },
  { id: 'storm', label: { de: 'Gewittersturm', en: 'Thunderstorm' }, values: { time: 16.0, haze: 0.62, clouds: 0.7, weather: 'storm', swellHeight: 0.92, swellPeriod: 8.4, wind: 18.5 } },
  { id: 'night', label: { de: 'Mondnacht', en: 'Moonlight' }, values: { time: 22.5, haze: 0.25, clouds: 0.15, weather: 'fair', swellHeight: 0.35, swellPeriod: 7, wind: 3 } },
];

const STORAGE_KEY = 'swash.settings.v1';

export class Settings {
  readonly values: Values;
  private readonly listeners = new Map<SettingKey | '*', Set<(key: SettingKey) => void>>();
  /** Values shown for this visit only (from the address), with what stays stored meanwhile. */
  private readonly held = new Map<SettingKey, unknown>();

  constructor(private readonly storage: Storage | null = safeStorage()) {
    this.values = Object.fromEntries(Object.entries(SETTINGS).map(([k, d]) => [k, d.value])) as Values;
    try {
      const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
      for (const [k, v] of Object.entries(saved)) if (k in SETTINGS) this.assign(k as SettingKey, v as never);
    } catch { /* a damaged entry simply means defaults */ }
  }

  get<K extends SettingKey>(key: K): Values[K] { return this.values[key]; }

  set<K extends SettingKey>(key: K, value: Values[K]): void {
    this.held.delete(key);
    if (!this.assign(key, value)) return;
    this.save();
    this.emit(key);
  }

  apply(values: Partial<Values>): void {
    const changed = (Object.keys(values) as SettingKey[]).filter((k) => this.assign(k, values[k] as never));
    this.save();
    changed.forEach((k) => this.emit(k));
  }

  /** Shows `value` for this visit without storing it, as an address that names it asks; set() ends that. */
  hold<K extends SettingKey>(key: K, value: Values[K]): void {
    const stored = this.values[key];
    if (this.assign(key, value) && !this.held.has(key)) this.held.set(key, stored);
  }

  /** Everything back to its default, except the place: that would load the page anew. */
  reset(): void { this.apply(Object.fromEntries(Object.entries(SETTINGS).filter(([k]) => k !== 'scene').map(([k, d]) => [k, d.value])) as Partial<Values>); }

  /** Calls back on change; with `now` also once immediately. Returns the unsubscribe function. */
  on(key: SettingKey | '*', fn: (key: SettingKey) => void, now = false): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    if (now) { if (key === '*') (Object.keys(SETTINGS) as SettingKey[]).forEach(fn); else fn(key); }
    return () => set.delete(fn);
  }

  private assign<K extends SettingKey>(key: K, value: Values[K]): boolean {
    const d = SETTINGS[key] as SettingDef;
    let v: unknown = value;
    if (d.kind === 'range') { v = Number(value); if (!Number.isFinite(v)) return false; v = Math.min(d.max, Math.max(d.min, v as number)); }
    if (d.kind === 'toggle') v = Boolean(value);
    if (d.kind === 'choice' && !d.options.some((o) => o.id === value)) return false;
    if (this.values[key] === v) return false;
    (this.values as Record<string, unknown>)[key] = v;
    return true;
  }

  private emit(key: SettingKey): void {
    for (const fn of this.listeners.get(key) ?? []) fn(key);
    for (const fn of this.listeners.get('*') ?? []) fn(key);
  }

  private save(): void {
    const out: Record<string, unknown> = {};
    for (const [k, d] of Object.entries(SETTINGS)) {
      const v = this.held.has(k as SettingKey) ? this.held.get(k as SettingKey) : this.values[k as SettingKey];
      if (v !== d.value) out[k] = v;
    }
    try { this.storage?.setItem(STORAGE_KEY, JSON.stringify(out)); } catch { /* private mode */ }
  }
}

function safeStorage(): Storage | null { try { return globalThis.localStorage ?? null; } catch { return null; } }
