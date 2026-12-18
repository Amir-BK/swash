/** The eight tools as data, for the radial menu, the help and the hands themselves. */
import type { Text } from '../settings.ts';
import type { ToolId } from './types.ts';

export interface Tool {
  id: ToolId;
  label: Text;
  hint: Text;
  /** Radius in metres: at the start, smallest, largest. */
  radius: number;
  min: number;
  max: number;
}

const t = (de: string, en: string): Text => ({ de, en });

export const TOOLS: readonly Tool[] = [
  { id: 'hand', label: t('Hand', 'Hand'), hint: t('Greifen, Sand streichen, mit kurzen Klicks festklopfen, ins Wasser fassen. Auf feuchtem Sand still halten formt eine Sandkugel, die wächst, solange man drückt; ein Klick legt sie ab, Alt + Klick setzt sie ein', 'Grab, stroke the sand, pat it firm with short clicks, reach into the water. Held still on damp sand it forms a ball of sand that grows while you press; a click lays it down, Alt + click sets it into the beach'), radius: 0.08, min: 0.04, max: 0.22 },
  { id: 'shovel', label: t('Schaufel', 'Shovel'), hint: t('Graben: der Sand ist weg, es bleibt ein Loch. Mit Alt aufhäufen. Mausrad oder + und −: Größe', 'Dig: the sand is gone, a hole is left. Heap up with Alt. Wheel or + and −: size'), radius: 0.17, min: 0.07, max: 0.5 },
  { id: 'pour', label: t('Aufschütten', 'Heap up'), hint: t('Sand aufschütten: er rieselt zu einem Haufen. Mit Alt abtragen. Mausrad oder + und −: Größe', 'Pour sand: it runs down into a heap. Take it away with Alt. Wheel or + and −: size'), radius: 0.17, min: 0.07, max: 0.5 },
  { id: 'stick', label: t('Stock', 'Stick'), hint: t('Feine Rillen ziehen. Mausrad oder + und −: Breite', 'Draw fine grooves. Wheel or + and −: width'), radius: 0.03, min: 0.018, max: 0.07 },
  { id: 'ball', label: t('Strandball', 'Beach ball'), hint: t('Mit Schwung loslassen oder halten für mehr Kraft', 'Release in motion, or hold for more power'), radius: 0.2, min: 0.2, max: 0.2 },
  { id: 'bucket', label: t('Eimer', 'Bucket'), hint: t('Schwebt vor dir wie ein Stein, das Mausrad trägt ihn weiter weg oder näher. Über dem Wasser schöpfen, halten zum Ausgießen, mit Alt auch ins Wasser. G oder ein anderes Werkzeug stellt ihn ab, ein Klick auf ihn oder die 6 holt ihn zurück', 'Floats ahead of you like a stone; the wheel carries it further or closer. Scoop over the water, hold to pour, with Alt into the water too. G or another tool sets it down, a click on it or 6 takes it back'), radius: 0.12, min: 0.12, max: 0.12 },
  // Radius: half the thickness of the wall; it stands 1.5 times as high as it is thick (WALL_HEIGHT in src/sim/sand/law.ts).
  { id: 'wall', label: t('Mauer', 'Wall'), hint: t('Gedrückt halten und ziehen: entlang der Linie ploppen Mauern aus feuchtem Bausand auf. Nochmal darüberziehen macht sie höher, das Mausrad oder + und − dicker oder dünner. Mit der Hand festklopfen, mit der Schaufel abtragen', 'Hold and drag: walls of damp building sand pop up along the line. Drag over them again to build higher, the wheel or + and − makes them thicker or thinner. Pat them firm with the hand, take them away with the shovel'), radius: 0.07, min: 0.035, max: 0.16 },
  // Radius: of the orb as it starts to grow; it grows while the button is held over water, up to 4 m (Orb.ts).
  { id: 'orb', label: t('Wasserball', 'Water orb'), hint: t('Über Wasser gedrückt halten: eine Kugel aus Wasser steigt auf und wächst, solange man hält, bis zu acht Meter groß. Ein Klick woanders, Alt + Klick oder G wirft sie dorthin, wo der Zeiger ist, und sie flutet den Ort; das Wasser läuft zurück ins Meer', 'Hold over water: a ball of water rises and grows while you hold, up to eight metres across. A click elsewhere, Alt + click or G throws it where the pointer is, and it floods the place; the water runs back to the sea'), radius: 0.1, min: 0.1, max: 0.1 },
];

export const toolById = (id: ToolId): Tool => TOOLS.find((tool) => tool.id === id) ?? TOOLS[0];
