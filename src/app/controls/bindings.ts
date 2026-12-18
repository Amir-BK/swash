/**
 * The input map as data: the input layer reads the keys from here and the UI
 * prints the same table as help, so both can never disagree. Keys are physical
 * positions (event.code), hence identical on every keyboard layout.
 *
 * Every key and button does one thing, whatever the situation: no key both moves the visitor and works the
 * hands (Space only jumps, surfaces and rises; G throws; Shift only runs, Alt is the alternate hand). Only the
 * hand's own button acts on what is in the hand, as in every game: the left button takes a stone and, held and
 * released, throws it. lab/controls checks the table and the gamepad for keys with two actions.
 */
import type { Text } from '../settings.ts';

export type ActionId =
  | 'forward' | 'back' | 'left' | 'right' | 'fast' | 'down' | 'up' | 'fly'
  | 'lookLeft' | 'lookRight' | 'lookUp' | 'lookDown' | 'look' | 'zoom' | 'walkTo'
  | 'use' | 'alternate' | 'throw' | 'turnLeft' | 'turnRight' | 'tumble' | 'bigger' | 'smaller' | 'menu'
  | 'tool1' | 'tool2' | 'tool3' | 'tool4' | 'tool5' | 'nextTool' | 'previousTool'
  | 'tool6' | 'tool7' | 'tool8' | 'spawn' | 'undo';

export type InputGroup = 'look' | 'move' | 'hands';
export const INPUT_GROUPS: { id: InputGroup; label: Text }[] = [
  { id: 'look', label: { de: 'Umsehen', en: 'Look' } },
  { id: 'move', label: { de: 'Bewegen', en: 'Move' } },
  { id: 'hands', label: { de: 'Anfassen', en: 'Touch' } },
];

export interface InputEntry {
  action: ActionId;
  group: InputGroup;
  label: Text;
  /** event.code values, any of them works. */
  keys: readonly string[];
  /** With ego controls (ControlOptions.ego): the mouse is captured and the hands work in the middle of the picture. */
  mouse?: Text;
  /** The mouse as a pointer instead, where it differs; null: nothing for the mouse. See inputMap(). */
  pointer?: Text | null;
  touch?: Text;
  /** Names of a standard gamepad. */
  gamepad?: string;
  /** Works as well but need not be listed in a short help. */
  minor?: boolean;
}

const t = (de: string, en: string): Text => ({ de, en });

export const INPUT_MAP: readonly InputEntry[] = [
  { action: 'look', group: 'look', label: t('Umsehen', 'Look around'), keys: [], mouse: t('Maus bewegen', 'Move the mouse'), pointer: t('Rechte Maustaste ziehen', 'Drag with right button'), touch: t('Ein Finger auf Himmel oder Meer', 'One finger on sky or sea'), gamepad: 'RS' },
  { action: 'zoom', group: 'look', label: t('Heranzoomen und zurück', 'Zoom in and out'), keys: [], mouse: t('Mausrad', 'Wheel'), touch: t('Zwei Finger spreizen', 'Pinch') },
  { action: 'lookLeft', group: 'look', label: t('Blick nach links', 'Look left'), keys: ['KeyJ'], minor: true },
  { action: 'lookRight', group: 'look', label: t('Blick nach rechts', 'Look right'), keys: ['KeyL'], minor: true },
  { action: 'lookUp', group: 'look', label: t('Blick nach oben', 'Look up'), keys: ['KeyI'], minor: true },
  { action: 'lookDown', group: 'look', label: t('Blick nach unten', 'Look down'), keys: ['KeyK'], minor: true },

  { action: 'forward', group: 'move', label: t('Vorwärts', 'Forward'), keys: ['KeyW', 'ArrowUp'], touch: t('Zwei Finger schieben', 'Push with two fingers'), gamepad: 'LS' },
  { action: 'left', group: 'move', label: t('Links', 'Left'), keys: ['KeyA', 'ArrowLeft'] },
  { action: 'back', group: 'move', label: t('Zurück', 'Back'), keys: ['KeyS', 'ArrowDown'] },
  { action: 'right', group: 'move', label: t('Rechts', 'Right'), keys: ['KeyD', 'ArrowRight'] },
  { action: 'walkTo', group: 'move', label: t('Dorthin gehen', 'Walk there'), keys: [], pointer: t('Klick auf fernen Strand', 'Click on the distant beach'), touch: t('Auf fernen Strand tippen', 'Tap the distant beach') },
  { action: 'fast', group: 'move', label: t('Schneller', 'Faster'), keys: ['ShiftLeft', 'ShiftRight'], gamepad: 'L3' },
  { action: 'down', group: 'move', label: t('Ducken, tauchen, tiefer fliegen', 'Crouch, dive, fly lower'), keys: ['KeyC', 'ControlLeft', 'ControlRight'], gamepad: 'B' },
  { action: 'up', group: 'move', label: t('Springen, auftauchen, höher fliegen', 'Jump, surface, fly higher'), keys: ['Space'], gamepad: 'A' },
  { action: 'fly', group: 'move', label: t('Fliegen ein und aus', 'Fly on and off'), keys: ['KeyF'], gamepad: 'Y' },

  { action: 'use', group: 'hands', label: t('Greifen, graben, Mauern ziehen, ins Wasser fassen', 'Grab, dig, draw walls, reach into the water'), keys: ['Enter'], mouse: t('Linke Maustaste', 'Left button'), touch: t('Berühren und ziehen', 'Touch and drag'), gamepad: 'RT' },
  // G also sets the bucket down; the hint of the bucket says so. Not in the label: on a gamepad the trigger throws, the bucket goes down with another tool.
  { action: 'throw', group: 'hands', label: t('Stein, Sandkugel oder Wasserball werfen: halten und loslassen', 'Throw a stone, a ball of sand or a water orb: hold and release'), keys: ['KeyG'], mouse: t('Stein oder Sandkugel in der Hand: Maustaste halten und loslassen', 'Stone or ball of sand in the hand: hold the button and let go'), pointer: t('Mit Schwung loslassen', 'Release in motion'), touch: t('Mit Schwung loslassen', 'Release in motion'), gamepad: 'RT' },
  { action: 'alternate', group: 'hands', label: t('Schaufel häuft auf; Sandkugel beim Ablegen einsetzen; Wasserball auch aufs Wasser werfen', 'Shovel heaps up; set a ball of sand into the beach as it is laid; throw a water orb onto water too'), keys: ['AltLeft', 'AltRight'], mouse: t('Rechte Maustaste gedrückt halten', 'Hold the right button'), pointer: null, gamepad: 'LT' },
  { action: 'turnLeft', group: 'hands', label: t('Stein nach links drehen', 'Turn stone left'), keys: ['KeyQ'], gamepad: 'D-Pad ←' },
  { action: 'turnRight', group: 'hands', label: t('Stein nach rechts drehen', 'Turn stone right'), keys: ['KeyE'], gamepad: 'D-Pad →' },
  { action: 'tumble', group: 'hands', label: t('Stein kippen, mit der Maus frei drehen', 'Tip stone, turn freely with the mouse'), keys: ['KeyR'], gamepad: 'X' },
  { action: 'bigger', group: 'hands', label: t('Pinsel größer (Schaufel, Aufschütten, Stock, Mauer); Sandkugel größer; Stein, Eimer oder Wasserball weiter weg, ein Stein auf dem Sand in ihn hinein (dann ziehen: Furche)', 'Larger brush (shovel, heap up, stick, wall); larger ball of sand; stone, bucket or water orb further away, a stone on the sand into it (then drag: a furrow)'), keys: ['BracketRight', 'Equal', 'NumpadAdd'], mouse: t('Mausrad, solange der Ring des Werkzeugs auf dem Sand liegt; mit Stein, Sandkugel, Eimer oder Wasserball', 'Wheel while the ring of the tool lies on the sand; with a stone, a ball of sand, the bucket or a water orb'), gamepad: 'D-Pad ↑' },
  { action: 'smaller', group: 'hands', label: t('Pinsel kleiner; Sandkugel kleiner; Stein aus dem Sand heraus, Stein, Eimer oder Wasserball näher', 'Smaller brush; smaller ball of sand; stone out of the sand, stone, bucket or water orb closer'), keys: ['Slash', 'Minus', 'BracketLeft', 'NumpadSubtract'], gamepad: 'D-Pad ↓' },
  { action: 'menu', group: 'hands', label: t('Werkzeug wählen', 'Choose tool'), keys: ['Tab'], mouse: t('Kurzer Rechtsklick, Maus zum Werkzeug, Linksklick', 'Short right click, move the mouse to a tool, left click'), pointer: t('Rechtsklick', 'Right click'), touch: t('Lange auf Himmel oder Meer drücken', 'Long press on sky or sea'), gamepad: 'View' },
  { action: 'spawn', group: 'hands', label: t('Stein herbeiholen: Menü halten, Stein wählen, loslassen', 'Bring a stone: hold for the menu, pick a stone, let go'), keys: ['KeyB'] },
  { action: 'undo', group: 'hands', label: t('Zuletzt herbeigeholten Stein wieder entfernen', 'Take the stone brought last away again'), keys: ['KeyZ'] },
  { action: 'tool1', group: 'hands', label: t('Hand', 'Hand'), keys: ['Digit1', 'Numpad1'] },
  { action: 'tool2', group: 'hands', label: t('Schaufel', 'Shovel'), keys: ['Digit2', 'Numpad2'] },
  { action: 'tool3', group: 'hands', label: t('Aufschütten', 'Heap up'), keys: ['Digit3', 'Numpad3'] },
  { action: 'tool4', group: 'hands', label: t('Stock', 'Stick'), keys: ['Digit4', 'Numpad4'] },
  { action: 'tool5', group: 'hands', label: t('Strandball', 'Beach ball'), keys: ['Digit5', 'Numpad5'] },
  { action: 'tool6', group: 'hands', label: t('Eimer', 'Bucket'), keys: ['Digit6', 'Numpad6'] },
  { action: 'tool7', group: 'hands', label: t('Mauer', 'Wall'), keys: ['Digit7', 'Numpad7'] },
  { action: 'tool8', group: 'hands', label: t('Wasserball', 'Water orb'), keys: ['Digit8', 'Numpad8'] },
  { action: 'nextTool', group: 'hands', label: t('Nächstes Werkzeug', 'Next tool'), keys: [], gamepad: 'RB', minor: true },
  { action: 'previousTool', group: 'hands', label: t('Voriges Werkzeug', 'Previous tool'), keys: [], gamepad: 'LB', minor: true },
];

/**
 * The map for the mouse in use: with ego controls as it stands, with the mouse as a pointer (a browser without
 * pointer lock, or ControlOptions.ego off) with the gestures of that.
 */
export function inputMap(ego: boolean): readonly InputEntry[] {
  if (ego) return INPUT_MAP;
  return INPUT_MAP.map(({ pointer, ...entry }) => (pointer === undefined ? entry : { ...entry, mouse: pointer ?? undefined }));
}
