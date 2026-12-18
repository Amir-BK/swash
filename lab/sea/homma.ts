/**
 * Homma (1950): long waves around a circular island, a vertical wall of radius a on a paraboloidal shoal
 * h = h0 (r / b)^2 for a <= r <= b and h0 beyond. Exact solution of div(g h grad eta) + w^2 eta = 0 for an
 * incident wave exp(i k0 x), time factor exp(-i w t): Bessel functions outside the shoal, powers of r on
 * it, matched at r = b, no flux at r = a. The exact solution for the diffraction check in lab/sea.
 */
type C = [number, number];
const EULER = 0.5772156649015329;
const cadd = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const csub = (a: C, b: C): C => [a[0] - b[0], a[1] - b[1]];
const cmul = (a: C, b: C): C => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cdiv = (a: C, b: C): C => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
const cscale = (a: C, s: number): C => [a[0] * s, a[1] * s];
const cexp = (a: C): C => { const e = Math.exp(a[0]); return [e * Math.cos(a[1]), e * Math.sin(a[1])]; };
const IPOW: C[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

/** J_0 .. J_(nmax+1) at x by Miller's backward recurrence. */
export function besselJ(nmax: number, x: number): Float64Array {
  const top = Math.max(nmax, Math.ceil(x));
  const M = 2 * Math.ceil((top + 20 + Math.sqrt(40 * top)) / 2);
  const out = new Float64Array(nmax + 2);
  let jp = 0, j = 1e-30, sum = 0;
  for (let k = M; k >= 1; k--) {
    const jm = ((2 * k) / x) * j - jp;
    jp = j;
    j = jm;
    const n = k - 1;
    if (n <= nmax + 1) out[n] = j;
    if (n > 0 && n % 2 === 0) sum += 2 * j;
    if (Math.abs(j) > 1e200) {
      j *= 1e-200; jp *= 1e-200; sum *= 1e-200;
      for (let q = 0; q < out.length; q++) out[q] *= 1e-200;
    }
  }
  sum += j;
  for (let q = 0; q < out.length; q++) out[q] /= sum;
  return out;
}

/** Y_0 .. Y_(nmax+1) at x: series for Y_0 and Y_1 (Abramowitz and Stegun 9.1.11), then upwards. */
export function besselY(nmax: number, x: number, J: Float64Array): Float64Array {
  const q = (x * x) / 4;
  let term = 1, H = 0, s0 = 0;
  for (let k = 1; k < 400; k++) {
    term *= q / (k * k);
    H += 1 / k;
    const t = (k % 2 === 1 ? 1 : -1) * H * term;
    s0 += t;
    if (k > q && Math.abs(t) < 1e-18 * Math.max(1, Math.abs(s0))) break;
  }
  const y0 = (2 / Math.PI) * ((Math.log(x / 2) + EULER) * J[0] + s0);
  let s1 = 0, tk = 1, psi = -EULER;
  for (let k = 0; k < 400; k++) {
    if (k > 0) { tk *= -q / (k * (k + 1)); psi += 1 / k; }
    const t = (2 * psi + 1 / (k + 1)) * tk;
    s1 += t;
    if (k > q && Math.abs(t) < 1e-18 * Math.max(1, Math.abs(s1))) break;
  }
  const y1 = -2 / (Math.PI * x) + (2 / Math.PI) * Math.log(x / 2) * J[1] - (x / (2 * Math.PI)) * s1;
  const Y = new Float64Array(nmax + 2);
  Y[0] = y0;
  Y[1] = y1;
  for (let n = 1; n <= nmax; n++) Y[n + 1] = ((2 * n) / x) * Y[n] - Y[n - 1];
  return Y;
}

export interface Homma { k0: number; terms: number; eta(x: number, z: number): C }

/** The island centred at the origin; eta for unit incident amplitude, NaN inside the wall. */
export function homma(a: number, b: number, h0: number, omega: number, g = 9.81): Homma {
  const k0 = omega / Math.sqrt(g * h0);
  const N = Math.ceil(k0 * 400 + 20);
  const xb = k0 * b;
  const Jb = besselJ(N + 1, xb);
  const Yb = besselY(N + 1, xb, Jb);
  const lnA = Math.log(a / b);
  const coef: { s1: C; s2: C; C: C; D: C; B: C }[] = [];
  for (let n = 0; n <= N; n++) {
    const disc = 1 + n * n - xb * xb;
    const s1: C = disc >= 0 ? [-1 + Math.sqrt(disc), 0] : [-1, Math.sqrt(-disc)];
    const s2: C = disc >= 0 ? [-1 - Math.sqrt(disc), 0] : [-1, -Math.sqrt(-disc)];
    // No flux at r = a: D = beta C.
    const beta = cscale(cmul(cdiv(s1, s2), cexp(cscale(csub(s1, s2), lnA))), -1);
    const J = Jb[n], Y = Yb[n];
    const Jd = n === 0 ? -Jb[1] : Jb[n - 1] - (n / xb) * Jb[n];
    const Yd = n === 0 ? -Yb[1] : Yb[n - 1] - (n / xb) * Yb[n];
    const onePlus = cadd([1, 0], beta);
    const sb = cadd(s1, cmul(beta, s2));
    const den = csub(cscale(cmul([Jd, Yd], onePlus), k0), cscale(cmul(sb, [J, Y]), 1 / b));
    const Cn = cdiv([0, 2 / (Math.PI * b)], den);
    coef.push({ s1, s2, C: Cn, D: cmul(beta, Cn), B: cdiv(csub(cmul(Cn, onePlus), [J, 0]), [J, Y]) });
  }
  const eta = (x: number, z: number): C => {
    const r = Math.hypot(x, z);
    const th = Math.atan2(z, x);
    if (r < a) return [NaN, NaN];
    let Jr: Float64Array | null = null, Yr: Float64Array | null = null;
    if (r > b) { Jr = besselJ(N + 1, k0 * r); Yr = besselY(N + 1, k0 * r, Jr); }
    const lnr = Math.log(r / b);
    let out: C = [0, 0];
    for (let n = 0; n <= N; n++) {
      const c = coef[n];
      const R = Jr && Yr ? cadd([Jr[n], 0], cmul(c.B, [Jr[n], Yr[n]])) : cadd(cmul(c.C, cexp(cscale(c.s1, lnr))), cmul(c.D, cexp(cscale(c.s2, lnr))));
      out = cadd(out, cscale(cmul(IPOW[n % 4], R), (n === 0 ? 1 : 2) * Math.cos(n * th)));
    }
    return out;
  };
  return { k0, terms: N, eta };
}
