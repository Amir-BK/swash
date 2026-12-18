/**
 * Condenses the input map for people: one line per idea instead of one per
 * action, for the device in use. Reads INPUT_MAP of the controls as it is and
 * works with any other list of the same shape.
 */
import type { Text } from '../app/settings.ts';
import type { IconName } from './icons.ts';
import { keyCaps, type KeyCap } from './keys.ts';
import { pick } from './language.ts';
import type { HelpDevice, HelpEntry, Language } from './types.ts';

export interface HelpLine {
  action: string;
  group?: string;
  label: string;
  /** Mouse button that belongs to the gesture. */
  picture: { icon: IconName; title: string } | null;
  /** Movement in words. */
  gesture: string;
  caps: KeyCap[];
}

/** Actions that are one idea for a person. Used only when the list contains all of them. */
const FOLDED: { actions: string[]; label: Text }[] = [
  { actions: ['forward', 'left', 'back', 'right'], label: { de: 'Gehen, schwimmen', en: 'Walk, swim' } },
  { actions: ['turnLeft', 'turnRight'], label: { de: 'Stein drehen', en: 'Turn stone' } },
  { actions: ['bigger', 'smaller'], label: { de: 'Pinselgröße (Schaufel, Aufschütten, Stock, Mauer); Abstand von Stein, Eimer und Wasserball', en: 'Brush size (shovel, heap up, stick, wall); distance of stone, bucket and water orb' } },
  // The bucket stays where another tool sets it down: the line of the tools says so, the cursor shows the rest.
  { actions: ['tool1', 'tool2', 'tool3', 'tool4', 'tool5', 'tool6', 'tool7', 'tool8'], label: { de: 'Werkzeuge; ein anderes stellt den Eimer ab, die 6 holt ihn zurück', en: 'Tools; another one sets the bucket down, 6 takes it back' } },
];

/** The first things to know, in this order. */
const ESSENTIAL = ['look', 'forward', 'use'];
const SHORT: Record<string, Text> = {
  look: { de: 'Umsehen', en: 'Look around' },
  forward: { de: 'Gehen', en: 'Walk' },
  use: { de: 'Anfassen, graben', en: 'Grab, dig' },
};

/** Finds the mouse button a description talks about. */
function buttonOf(mouse: Text): IconName | null {
  const words = mouse.en.toLowerCase();
  if (/wheel/.test(words)) return 'mouseWheel';
  if (/move the mouse/.test(words)) return 'mouseMove';
  if (/right/.test(words)) return 'mouseRight';
  if (/left|click/.test(words)) return 'mouseLeft';
  return null;
}

/** A plain "left button" needs no words next to the drawing of the mouse. */
const isPlain = (mouse: Text): boolean => /^(?:(?:the )?(?:left|right) (?:mouse )?button|(?:mouse )?wheel)$/i.test(mouse.en.trim());

function lineFor(members: HelpEntry[], label: string, device: HelpDevice, language: Language): HelpLine | null {
  const [first] = members;
  const line: HelpLine = { action: first.action, group: first.group, label, picture: null, gesture: '', caps: [] };
  if (device === 'touch') line.gesture = members.map((m) => (m.touch ? pick(m.touch, language) : '')).filter(Boolean).join(', ');
  else if (device === 'gamepad') line.caps = members.flatMap((m) => (m.gamepad ? padCaps(m.gamepad) : []));
  else {
    const mouse = members.find((m) => m.mouse)?.mouse;
    if (mouse) {
      const button = buttonOf(mouse);
      const words = pick(mouse, language);
      if (button) line.picture = { icon: button, title: words };
      if (!button || !isPlain(mouse)) line.gesture = words;
    }
    // A drawing of the mouse counts as the picture, not as a key.
    for (const caps of members.map((m) => (m.keys.length ? keyCaps(m.keys[0], language) : []))) {
      const pointer = caps.find((cap) => cap.icon?.startsWith('mouse'));
      if (pointer?.icon && !line.picture) line.picture = { icon: pointer.icon, title: pointer.title };
      else line.caps.push(...caps);
    }
    if (members.length === 1 && first.keys.length > 1 && !first.group) line.caps = first.keys.flatMap((key) => keyCaps(key, language)).filter((cap) => !cap.icon?.startsWith('mouse'));
  }
  return line.gesture || line.caps.length || line.picture ? line : null;
}

function padCaps(name: string): KeyCap[] {
  const arrows: Record<string, IconName> = { '←': 'arrowLeft', '→': 'arrowRight', '↑': 'arrowUp', '↓': 'arrowDown' };
  const cross = /^D-?Pad\s*([←→↑↓])$/i.exec(name);
  return [cross ? { text: '', icon: arrows[cross[1]], title: name } : { text: name, title: name }];
}

/** One line per idea for one device. Entries without anything for this device are left out. */
export function helpLines(entries: readonly HelpEntry[], device: HelpDevice, language: Language): HelpLine[] {
  const done = new Set<string>();
  const lines: HelpLine[] = [];
  for (const entry of entries) {
    if (entry.minor || done.has(entry.action)) continue;
    const fold = FOLDED.find((f) => f.actions.includes(entry.action) && f.actions.every((id) => entries.some((e) => e.action === id)));
    const members = fold ? fold.actions.map((id) => entries.find((e) => e.action === id)!) : [entry];
    members.forEach((member) => done.add(member.action));
    const line = lineFor(members, pick(fold?.label ?? entry.label, language), device, language);
    if (line) lines.push(line);
  }
  return lines;
}

/** The three lines of the first-visit hint. */
export function essentialLines(entries: readonly HelpEntry[], device: HelpDevice, language: Language): HelpLine[] {
  const lines = helpLines(entries, device, language);
  const marked = new Set(entries.filter((e) => e.essential).map((e) => e.action));
  const wanted = marked.size ? lines.filter((line) => marked.has(line.action)) : ESSENTIAL.flatMap((id) => lines.filter((line) => line.action === id));
  const chosen = (wanted.length ? wanted : lines).slice(0, 3);
  return chosen.map((line) => {
    const short = !marked.size ? SHORT[line.action] : undefined;
    // For a glance the drawing of the mouse says enough.
    const drawn = device === 'mouse' && line.picture !== null;
    return { ...line, label: short ? pick(short, language) : line.label, gesture: drawn ? '' : line.gesture, caps: drawn ? [] : line.caps };
  });
}

export const usualDevice = (): HelpDevice => (matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse');

/** Devices worth a page of their own on this machine. */
export function usefulDevices(entries: readonly HelpEntry[]): HelpDevice[] {
  const has = (query: string): boolean => matchMedia(query).matches;
  const devices: HelpDevice[] = [];
  const touch = has('(any-pointer: coarse)') && entries.some((e) => e.touch);
  if (has('(any-pointer: fine)') || !touch) devices.push('mouse');
  if (touch) devices.push('touch');
  let pads = false;
  try { pads = navigator.getGamepads().some((pad) => pad?.connected); } catch { /* blocked by policy */ }
  if (entries.some((e) => e.gamepad) && (pads || !has('(pointer: coarse)'))) devices.push('gamepad');
  return devices;
}
