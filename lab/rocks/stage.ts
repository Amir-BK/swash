/** Puts stones of the library onto the ground and remembers what was placed. */
import {
  AdditiveBlending, Box3, BufferAttribute, BufferGeometry, DoubleSide, Group, LineBasicMaterial, LineSegments, Mesh, MeshStandardNodeMaterial, Quaternion, Vector3, WireframeGeometry, type Scene,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { rockNodes } from '../../src/world/rocks/rockMaterial.ts';
import type { Rock, RockLibrary } from '../../src/world/rocks/RockLibrary.ts';

export interface Put {
  x?: number; z?: number;
  yaw?: number;
  /** Degrees around x and z, or the number of a rest pose. */
  tilt?: [number, number];
  pose?: number;
  scale?: number;
  lod?: number;
  /** Share of the height below the ground. */
  sink?: number;
  /** Share of the height that is wet, 0 = dry. */
  wet?: number;
  algae?: number;
  /** Elevation of the water for algae. */
  water?: number;
  dust?: number;
  seed?: number;
  mode?: 'look' | 'hull' | 'low' | 'wire' | 'clay';
  label?: string;
}

const DRY = -1e3;

export class Stage {
  readonly group = new Group();
  readonly labels: { text: string; at: Vector3 }[] = [];
  private readonly materials = new Map<string, MeshStandardNodeMaterial>();
  private readonly clay = new MeshStandardNodeMaterial({ color: 0x8c857a, roughness: 0.8 });
  private readonly wire = new LineBasicMaterial({ color: 0x1a4a8a, transparent: true, opacity: 0.5 });
  private readonly shell = new MeshStandardNodeMaterial({ color: 0x3d7dc9, transparent: true, opacity: 0.28, side: DoubleSide, depthWrite: false, blending: AdditiveBlending });

  constructor(scene: Scene, private readonly library: RockLibrary) { scene.add(this.group); }

  clear(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      if (child instanceof LineSegments) child.geometry.dispose();
    }
    this.labels.length = 0;
  }

  /** One material per stone; what differs between copies comes from userData. */
  material(rock: Rock): MeshStandardNodeMaterial {
    const known = this.materials.get(rock.id);
    if (known) return known;
    const own = (name: string): unknown => uniform(0).onObjectUpdate(({ object }) => object!.userData[name] as number);
    const nodes = rockNodes(this.library, rock, { seed: own('seed'), wetLine: own('wetLine'), ground: 0, dust: own('dust'), algae: own('algae'), waterline: own('water') });
    const m = new MeshStandardNodeMaterial();
    m.colorNode = nodes.albedo;
    m.roughnessNode = nodes.roughness;
    m.normalNode = nodes.normalView;
    m.aoNode = nodes.occlusion;
    this.materials.set(rock.id, m);
    return m;
  }

  put(rock: Rock, o: Put = {}): Mesh {
    const scale = o.scale ?? 1;
    const turn = new Quaternion();
    if (o.pose !== undefined) turn.set(...rock.rest[Math.min(o.pose, rock.rest.length - 1)].rotation);
    if (o.tilt) turn.premultiply(new Quaternion().setFromAxisAngle(X, (o.tilt[0] * Math.PI) / 180)).premultiply(new Quaternion().setFromAxisAngle(Z, (o.tilt[1] * Math.PI) / 180));
    turn.premultiply(new Quaternion().setFromAxisAngle(Y, ((o.yaw ?? 0) * Math.PI) / 180));
    let low = Infinity, high = -Infinity;
    const v = new Vector3();
    for (let i = 0; i < rock.hull.length; i += 3) {
      const y = v.fromArray(rock.hull, i).applyQuaternion(turn).y * scale;
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    const y = -low - (high - low) * (o.sink ?? 0.06);
    const geometry = o.mode === 'low' ? withNormals(rock.low) : rock.lods[Math.min(o.lod ?? 0, rock.lods.length - 1)];
    const mesh = new Mesh(geometry, o.mode === 'low' || o.mode === 'clay' ? this.clay : this.material(rock));
    mesh.position.set(o.x ?? 0, y, o.z ?? 0);
    mesh.quaternion.copy(turn);
    mesh.scale.setScalar(scale);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.userData = { seed: o.seed ?? 0.37, wetLine: o.wet ? y + low + (high - low) * o.wet : DRY, dust: o.dust ?? 1, algae: o.algae ?? 0, water: o.water ?? 0 };
    this.group.add(mesh);
    if (o.mode === 'hull') {
      const g = new BufferGeometry().setAttribute('position', new BufferAttribute(rock.hull, 3)).setIndex(new BufferAttribute(rock.hullIndex, 1)).toNonIndexed();
      g.computeVertexNormals();
      this.along(mesh, new Mesh(g, this.shell));
      this.along(mesh, new LineSegments(new WireframeGeometry(g), this.wire));
    }
    if (o.mode === 'wire' || o.mode === 'low') this.along(mesh, new LineSegments(new WireframeGeometry(geometry), this.wire));
    mesh.updateMatrixWorld(true);
    if (o.label) this.labels.push({ text: o.label, at: new Vector3(mesh.position.x, 0, mesh.position.z + new Box3().setFromObject(mesh).getSize(v).z * 0.55) });
    return mesh;
  }

  private along(mesh: Mesh, extra: Mesh | LineSegments): void {
    extra.position.copy(mesh.position);
    extra.quaternion.copy(mesh.quaternion);
    extra.scale.copy(mesh.scale).multiplyScalar(1.001);
    this.group.add(extra);
  }

  get bounds(): Box3 { return new Box3().setFromObject(this.group); }
}

const X = new Vector3(1, 0, 0), Y = new Vector3(0, 1, 0), Z = new Vector3(0, 0, 1);

function withNormals(g: BufferGeometry): BufferGeometry {
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  return g;
}
