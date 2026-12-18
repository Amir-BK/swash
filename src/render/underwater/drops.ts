/**
 * Drops on the glass. A drop stays where it is until it outgrows the grip of the surface,
 * then it runs, swallows what is in its way and leaves beads behind. Lengths are in picture
 * heights (52 mm of glass, see lens.wgsl), y points down.
 */
interface Drop {
  x: number; y: number;
  vx: number; vy: number;
  /** Radius now and when it was last whole. */
  r: number; full: number;
  seed: number;
  /** Seconds until it appears. */
  wait: number;
  /** Seconds since it appeared, and when it will have dried. */
  age: number; life: number;
  /** Distance run since the last bead. */
  run: number;
}

/** One millimetre of glass. */
const MM = 1 / 52;
const CAPACITY = 320;
/** The waterline is followed on this grid. */
const CELLS: [number, number] = [26, 15];
/** Radius from which gravity wins. */
const GRIP = 1.25 * MM;
/** State of a cell of the glass before the first reading. */
const UNKNOWN = 2;

const noise = (x: number): number => {
  const i = Math.floor(x);
  const f = x - i;
  const h = (n: number): number => { const s = Math.sin(n * 127.1) * 43758.5453; return s - Math.floor(s); };
  return h(i) + (h(i + 1) - h(i)) * f * f * (3 - 2 * f);
};

export class DropField {
  readonly capacity = CAPACITY;
  /** Shifts the patterns on the glass, so that no two dives look alike. */
  readonly salt: [number, number] = [0.37, 0.81];
  private list: Drop[] = [];
  /** Per cell of the glass: 1 under water, 0 in air, UNKNOWN until the next reading. */
  private readonly under = new Uint8Array(CELLS[0] * CELLS[1]).fill(UNKNOWN);
  private readonly data = new Float32Array(CAPACITY * 8);

  get count(): number { return this.list.length; }

  clear(): void {
    this.list.length = 0;
    this.under.fill(UNKNOWN);
  }

  private add(x: number, y: number, r: number, wait: number, life: number): void {
    if (this.list.length < CAPACITY) this.list.push({ x, y, r: 0, vx: 0, vy: 0, seed: Math.random() * 100, wait, age: 0, life, full: r, run: 0 });
  }

  /** A few small drops, 0 = none .. 1 = drenched. */
  spray(amount: number, aspect = 16 / 9): void {
    const a = Math.min(1, Math.max(0, amount));
    const n = Math.max(1, Math.round((1 + 21 * a) * (0.7 + 0.6 * Math.random())));
    for (let i = 0; i < n; i++) {
      const big = Math.random() ** 3;
      this.add(Math.random() * aspect, Math.random(), (0.28 + (0.45 + 1.1 * a) * big) * MM, Math.random() * 0.12, 1.4 + 2.2 * Math.random() + 0.8 * big);
    }
  }

  /** gravity: its part in the plane of the glass, 1 = upright camera. line: height above the water in metres. */
  step(dt: number, aspect: number, gravity: [number, number], line: ((u: number, v: number) => number) | null, amount: number): void {
    this.surface(aspect, gravity, line, amount);
    const size = Math.hypot(gravity[0], gravity[1]);
    const g: [number, number] = size > 1e-3 ? [gravity[0] / size, gravity[1] / size] : [0, 1];
    const born: [number, number, number, number, number][] = [];
    for (const d of this.list) {
      if (d.wait > 0) { d.wait -= dt; continue; }
      d.age += dt;
      const left = Math.max(0, 1 - d.age / d.life);
      d.r = d.full * (0.6 + 0.4 * Math.min(1, left / 0.35));
      // Grip varies over the glass, which makes drops hesitate and set off again.
      const grip = GRIP * (0.72 + 0.6 * noise(d.y * 9 + d.seed));
      const pull = size * Math.min(1, left * 2) * (d.r * d.r - grip * grip) / (GRIP * GRIP);
      const wanted = pull > 0 ? Math.min(0.17 * pull ** 0.8, 0.95) : 0;
      const speed = Math.hypot(d.vx, d.vy);
      const next = speed + (wanted - speed) * (1 - Math.exp(-dt / (wanted > speed ? 0.14 : 0.06)));
      const sway = 0.5 * (noise(d.y * 7.3 + d.seed * 3.1) - 0.5) + 0.3 * (noise(d.y * 23 + d.seed) - 0.5);
      const dx = g[0] - g[1] * sway;
      const dy = g[1] + g[0] * sway;
      const n = Math.hypot(dx, dy);
      d.vx = (dx / n) * next;
      d.vy = (dy / n) * next;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.run += next * dt;
      if (next > 0.05 && d.run > d.r * (1.6 + 2.2 * noise(d.y * 31 + d.seed))) {
        d.run = 0;
        const bead = d.r * (0.16 + 0.26 * Math.random() ** 2);
        if (bead > 0.12 * MM) born.push([d.x - (d.vx / next) * d.r * 1.15 + (Math.random() - 0.5) * d.r * 0.4, d.y - (d.vy / next) * d.r * 1.15, bead, 0, 0.5 + 1.6 * Math.random()]);
        d.full = Math.cbrt(Math.max(d.full ** 3 - 2 * bead ** 3, 1e-12));
      }
    }
    for (const b of born) this.add(...b);
    this.merge();
    this.list = this.list.filter((d) => (d.wait > 0 || d.age < d.life) && d.full > 0 && d.y - 2 * d.r < 1 && d.y > -0.1 && d.x > -0.1 && d.x < aspect + 0.1);
  }

  private merge(): void {
    const { list } = this;
    list.sort((a, b) => a.x - b.x);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.wait > 0 || a.full <= 0) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (b.x - a.x > 0.12) break;
        if (b.wait > 0 || b.full <= 0) continue;
        const reach = (a.r + b.r) * 0.82;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (dx * dx + dy * dy > reach * reach) continue;
        const big = a.r >= b.r ? a : b;
        const small = big === a ? b : a;
        // Beads that have just been dropped may touch the drop they came from.
        if (small.age < 0.25 && small.r < big.r * 0.45) continue;
        const m = big.full ** 3;
        const k = small.full ** 3;
        big.x += ((small.x - big.x) * k) / (m + k);
        big.y += ((small.y - big.y) * k) / (m + k);
        big.full = Math.cbrt(m + k);
        // Fresh water, so it takes longer to dry.
        big.age *= m / (m + k);
        small.full = 0;
        if (small === a) break;
      }
    }
  }

  /** Follows the waterline across the glass and leaves drops where the film tears. */
  private surface(aspect: number, gravity: [number, number], line: ((u: number, v: number) => number) | null, amount: number): void {
    const [nx, ny] = CELLS;
    if (!line) { this.under.fill(UNKNOWN); return; }
    let emerged = 0;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        const u = (i + 0.5) / nx;
        const v = (j + 0.5) / ny;
        const now = line(u, v) < 0 ? 1 : 0;
        if (this.under[k] === 1 && now === 0) {
          emerged++;
          // The film tears from the top.
          const way = gravity[1] >= 0 ? v : 1 - v;
          const x = (u + (Math.random() - 0.5) / nx) * aspect;
          const y = v + (Math.random() - 0.5) / ny;
          if (Math.random() < 0.20) {
            const r = (0.34 + 1.25 * Math.random() ** 2.6) * MM;
            this.add(x, y, r, 0.3 + 0.8 * way + 0.35 * Math.random(), 1 + 3 * Math.random() ** 1.3 + 20 * r);
          }
          // Larger ones gather in the streaks and run.
          if (Math.random() < 0.022) this.add(x, y, (1.5 + 0.8 * Math.random()) * MM, 0.35 + 0.6 * way + 0.9 * Math.random(), 2.4 + 1.6 * Math.random());
        }
        this.under[k] = now;
      }
    }
    if (emerged > nx * 3) { this.salt[0] = Math.random(); this.salt[1] = Math.random(); }
    // What is under water again has been washed off.
    if (amount > 0) this.list = this.list.filter((d) => line(d.x / aspect, d.y) > 0);
  }

  write(device: GPUDevice, buffer: GPUBuffer): number {
    const { data } = this;
    let n = 0;
    for (const d of this.list) {
      if (d.wait > 0 || d.r < 0.05 * MM) continue;
      const speed = Math.hypot(d.vx, d.vy);
      const left = Math.max(0, 1 - d.age / d.life);
      data.set([d.x, d.y, d.r, 1 + Math.min(speed * 2.4, 1.2), speed > 1e-4 ? -d.vx / speed : 0, speed > 1e-4 ? -d.vy / speed : -1, d.seed, Math.min(1, d.age / 0.2) * Math.min(1, left * 1.6)], n * 8);
      n++;
    }
    if (n) device.queue.writeBuffer(buffer, 0, data, 0, n * 8);
    return n;
  }
}
