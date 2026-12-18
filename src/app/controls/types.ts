/** Public types of the controls module. Units: metres, seconds, radians; screen positions in CSS pixels of the element. */
import type { PerspectiveCamera } from 'three/webgpu';
import type { Impulse, WaterSource } from '../../sim/Water.ts';
import type { SandLump } from '../../sim/sand/Tools.ts';
import type { AudioEvent, InteractionWorld, SandBrush, SandStamp, SprayBurst, Vec3 } from '../contracts.ts';
import type { Settings } from '../settings.ts';
import type { ActionId } from './bindings.ts';
import type { PailPose } from './Bucket.ts';
import type { OrbPose } from './Orb.ts';
import type { Tool } from './tools.ts';

export type Mode = 'walk' | 'swim' | 'dive' | 'fly';
export type ToolId = 'hand' | 'shovel' | 'pour' | 'stick' | 'ball' | 'bucket' | 'wall' | 'orb';
export type Device = 'mouse' | 'touch' | 'gamepad' | 'keyboard';

/** What lies under the pointer. `far` is ground beyond arm's reach: dragging there looks around, a click walks there. */
export type HoverKind = 'sky' | 'far' | 'sand' | 'water' | 'body';

/**
 * What a press would do, so the cursor can tell before it happens. On a body: `grab` lifts it, `drag` can only
 * pull or roll it over the ground, `heavy` does not move it at all. In the hand: `carry` lifted, `haul` dragged.
 */
export type CursorKind = 'none' | 'dot' | 'press' | 'stir' | 'dig' | 'pour' | 'groove' | 'wall' | 'grab' | 'drag' | 'heavy' | 'carry' | 'haul' | 'ball' | 'go'
  // The bucket: fill it here, tip it to pour here, or it has nothing to pour. Set down: `take` it back from
  // under the pointer, or it stands `away` from there and the cursor points to it.
  | 'scoop' | 'tip' | 'pail' | 'take' | 'away'
  // The water orb: `draw` it up out of the water here, or `hurl` the one in the hands to here.
  | 'draw' | 'hurl';

export interface Cursor {
  visible: boolean;
  kind: CursorKind;
  /** Screen position. */
  x: number;
  y: number;
  point: Vec3;
  normal: Vec3;
  /** Tool radius, or the radius of the body for `grab` and `carry`. */
  radius: number;
  /** 0..1 while a throw is being charged. */
  charge: number;
  /** 0..1: how hard the hands pull at a dragged body that does not follow, for example on dry sand. */
  strain: number;
  /** The button is down and the tool works. */
  active: boolean;
  /** The bucket: how far it is tipped in radians (0 upright), and how full it is, 0..1. */
  tilt?: number;
  fill?: number;
}

export interface Hover {
  kind: HoverKind;
  body: number | null;
  grabbable: boolean;
  point: Vec3;
  distance: number;
}

/** One object for the whole session, rewritten every frame. Copy what you want to keep. */
export interface ControlState {
  mode: Mode;
  /** Camera position including step sway. */
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  /** Eyes: 0 in the air, 1 under water. */
  submersion: number;
  /** Water depth where the visitor stands or floats. */
  depthAtFeet: number;
  tool: ToolId;
  hover: Hover;
  cursor: Cursor;
  /** Body in the hand. */
  carrying: number | null;
  /** The mouse is captured and looks around without a button. */
  locked: boolean;
  /** Nobody has touched anything for a while; the camera drifts and the UI may step back. */
  idle: boolean;
  device: Device;
}

/** Fits `ToolRing.open` in src/ui/ring.ts as it is. */
export interface ToolMenuRequest {
  /** Where to open, in pixels of the viewport. */
  x: number;
  y: number;
  tools: readonly Tool[];
  current: ToolId;
  onPick(id: string): void;
  /** To be called once the menu is gone. Until then keys and sticks belong to the menu. */
  onClose(id: string | null): void;
}

export interface SpawnMenuRequest {
  x: number;
  y: number;
  /** event.code of the key that opened it: letting it go picks what is highlighted. */
  key: string;
  onClose(): void;
}

/** All optional, so a lab or the app wires only what it needs. */
export interface ControlEvents {
  brush?(brush: SandBrush): void;
  stamp?(stamp: SandStamp): void;
  /** A firm lump of damp sand set onto the beach (the wall tool), see Sand.lump. */
  lump?(lump: SandLump): void;
  waterImpulse?(impulse: Impulse): void;
  spray?(burst: SprayBurst): void;
  audio?(event: AudioEvent): void;
  /** Asks for the radial tool menu. The pointer that asked is free again, so the menu can take it over. */
  toolMenu?(request: ToolMenuRequest): void;
  toolChange?(tool: ToolId): void;
  /**
   * Asks for the spawn menu (key B) at x, y in viewport pixels; src/app/spawn.ts has what it offers. `onClose` once it
   * is gone: until then keys and sticks belong to the menu.
   */
  spawnMenu?(request: SpawnMenuRequest): void;
  /** Takes the stone brought last with the spawn menu away again (key Z). */
  undoSpawn?(): void;
  /** The view jumped: temporal filters have to forget their history. */
  cut?(): void;
  /** Water poured into the world (volume above zero) or scooped out of it (below), see Water.addSource. */
  waterSource?(source: WaterSource): void;
  /** Cubic metres that scoops have really taken out of the world so far; the bucket fills by that. */
  waterTaken?(): number;
  /** Steps the water solver has run so far: a source handed in is used by the next one. */
  waterSteps?(): number;
  /** The bucket in the hand, every frame; not visible while another tool is chosen. */
  pail?(pose: PailPose): void;
  /** Cubic metres that the water orb's sources (WaterSource.book 'orb') have really taken out of the world so far. */
  waterDrawn?(): number;
  /** The water orbs in the hands and in the air, every frame; see Orb.ts. */
  orbs?(poses: readonly OrbPose[]): void;
}

export interface SavedView {
  position: [number, number, number];
  yaw: number;
  pitch: number;
  /** Vertical, in degrees. */
  fov: number;
  mode: Mode;
  /** Eye height above the ground. */
  stance: number;
}

export interface ControlOptions {
  element: HTMLElement;
  camera: PerspectiveCamera;
  world: InteractionWorld;
  settings: Settings;
  events?: ControlEvents;
  /** Draw the built-in cursor. Default true. */
  cursor?: boolean;
  /**
   * Ego controls for the mouse: a click captures it, then moving it looks around and the hands work in the middle of
   * the picture; Escape gives it back. Default false: the mouse points, the right button turns the view. Touch and
   * gamepad are the same either way, and so is a browser without pointer lock.
   */
  ego?: boolean;
  /** Seconds without input before the camera starts to drift, 0 turns it off. Default 45. */
  idleAfter?: number;
  /** Fastest throw in m/s for a mass in kg. Default: the rule of src/physics/Carry.ts. */
  throwLimit?: (mass: number) => number;
  /** Replaces default keys per action, as event.code. */
  keys?: Partial<Record<ActionId, readonly string[]>>;
  /** For tests: where keys arrive, and the time of an event in milliseconds. */
  keyTarget?: EventTarget;
  timeOf?: (event: Event) => number;
}
