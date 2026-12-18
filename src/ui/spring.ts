/** Damped springs for geometry that has to stay interruptible, such as the glass growing and shrinking. */
export interface SpringShape { stiffness: number; damping: number }

export class Spring {
  velocity = 0;
  target: number;

  constructor(public value: number, public shape: SpringShape) { this.target = value; }

  /** Advances by dt seconds. Returns true while it is still moving. */
  step(dt: number): boolean {
    // Semi-implicit Euler stays stable for these stiffnesses when a frame is split into 4 ms pieces.
    for (let left = Math.min(dt, 0.064); left > 1e-6; left -= 0.004) {
      const h = Math.min(0.004, left);
      this.velocity += (-this.shape.stiffness * (this.value - this.target) - this.shape.damping * this.velocity) * h;
      this.value += this.velocity * h;
    }
    if (Math.abs(this.value - this.target) > 0.05 || Math.abs(this.velocity) > 4) return true;
    this.value = this.target;
    this.velocity = 0;
    return false;
  }

  jump(value: number): void {
    this.value = this.target = value;
    this.velocity = 0;
  }
}

/** Runs a callback on every animation frame until it returns false. Starting twice is harmless. */
export class FrameLoop {
  private handle = 0;
  private last = 0;

  constructor(private readonly onFrame: (dt: number, now: number) => boolean) {}

  get running(): boolean { return this.handle !== 0; }

  start(): void {
    if (this.handle) return;
    this.last = performance.now();
    const tick = (now: number): void => {
      const dt = Math.max(0.001, (now - this.last) / 1000);
      this.last = now;
      this.handle = requestAnimationFrame(tick);
      if (!this.onFrame(dt, now)) this.stop();
    };
    this.handle = requestAnimationFrame(tick);
  }

  stop(): void {
    cancelAnimationFrame(this.handle);
    this.handle = 0;
  }
}
