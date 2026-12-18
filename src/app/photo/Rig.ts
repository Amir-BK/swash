/**
 * The camera of the photo mode floats freely: no body, no hands, no gravity. It glides to where the keys
 * send it, slower the closer it is to sand or water so that it can be put a few centimetres above the
 * sand or half under water, and it never goes into the sand.
 */
import { Euler, Vector3, type PerspectiveCamera } from 'three/webgpu';

/** Lowest point of the lens above the sand, metres. The near plane of the photo mode (5 mm, see PhotoMode) stays above the sand here. */
export const CLEARANCE = 0.03;
const LIMIT = (89 * Math.PI) / 180;

export interface RigGround {
  /** Sand height and water level at x, z, metres. */
  (x: number, z: number): { sand: number; level: number };
}

/** What the keys ask for: -1..1 along each axis of the view, and faster or slower. */
export interface RigInput { forward: number; right: number; up: number; fast: boolean }

export class Rig {
  readonly position = new Vector3();
  /** Same angles as the controls of the visitor: yaw 0 looks towards -Z, pitch up is positive. */
  yaw = 0;
  pitch = 0;
  private readonly velocity = new Vector3();
  private readonly euler = new Euler(0, 0, 0, 'YXZ');
  private readonly wish = new Vector3();

  /** Takes over the camera where it is. */
  from(camera: PerspectiveCamera): void {
    this.position.copy(camera.position);
    this.euler.setFromQuaternion(camera.quaternion, 'YXZ');
    this.yaw = this.euler.y;
    this.pitch = this.euler.x;
    this.velocity.set(0, 0, 0);
  }

  to(camera: PerspectiveCamera): void {
    camera.position.copy(this.position);
    camera.quaternion.setFromEuler(this.euler.set(this.pitch, this.yaw, 0, 'YXZ'));
  }

  turn(yaw: number, pitch: number): void {
    this.yaw = (this.yaw + yaw) % (2 * Math.PI);
    this.pitch = Math.min(LIMIT, Math.max(-LIMIT, this.pitch + pitch));
  }

  /** Metres per second at full key: from a hand's breadth a second next to the sand to a run high up. */
  speed(ground: RigGround): number {
    const g = ground(this.position.x, this.position.z);
    const near = Math.min(this.position.y - g.sand, Math.abs(this.position.y - g.level) + 0.05);
    return 2.2 * Math.min(6, Math.max(0.06, 0.1 + 0.5 * Math.max(near, 0)));
  }

  /** Moves along the view, up and down along the world's vertical. `push`: extra metres to move this frame, for fingers. */
  update(dt: number, input: RigInput, ground: RigGround, push?: Vector3): void {
    const speed = this.speed(ground) * (input.fast ? 4 : 1);
    const { wish } = this;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    // Forward follows the view, also up and down: flying towards a point is what framing asks for.
    wish.set(-sy * cp * input.forward + cy * input.right, sp * input.forward + input.up, -cy * cp * input.forward - sy * input.right);
    if (wish.lengthSq() > 1) wish.normalize();
    wish.multiplyScalar(speed);
    // Glides in and out within a fifth of a second.
    this.velocity.lerp(wish, 1 - Math.exp(-dt * 9));
    if (this.velocity.lengthSq() < 1e-8 && wish.lengthSq() === 0) this.velocity.set(0, 0, 0);
    this.position.addScaledVector(this.velocity, dt);
    if (push) this.position.add(push);
    const floor = ground(this.position.x, this.position.z).sand + CLEARANCE;
    if (this.position.y < floor) {
      this.position.y = floor;
      this.velocity.y = Math.max(this.velocity.y, 0);
    }
  }

  get moving(): boolean { return this.velocity.lengthSq() > 1e-6; }
}
