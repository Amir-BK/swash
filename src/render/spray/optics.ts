/**
 * Light scattered by a water ball, from geometric optics: mirror reflection, straight
 * passage, one and two inner reflections, with Fresnel losses and dispersion. Gives the
 * radiance of the whole disc of a drop per unit of sun illuminance as a function of the
 * angle between the sun ray and the viewing ray (0 = looking into the sun).
 *
 * Drops too small to be resolved on screen and mist use it directly, so they blaze
 * against the light, are faint from the side and carry a hint of a rainbow.
 */
import { DataUtils } from 'three/webgpu';

export const PHASE_SIZE = 512;
const INDEX = [1.3312, 1.3340, 1.3395] as const;

export function phaseTable(size = PHASE_SIZE, rays = 60000): Float32Array {
  const out = new Float32Array(size * 4);
  INDEX.forEach((n, channel) => {
    const energy = new Float64Array(size);
    for (let k = 0; k < rays; k++) {
      const b = Math.sqrt((k + 0.5) / rays);
      const i = Math.asin(b);
      const r = Math.asin(b / n);
      const c = Math.cos(i);
      const t = Math.cos(r);
      const fresnel = [((c - n * t) / (c + n * t)) ** 2, ((n * c - t) / (n * c + t)) ** 2];
      for (let p = 0; p < 4; p++) {
        let share = 0;
        for (const f of fresnel) share += 0.5 * (p === 0 ? f : (1 - f) ** 2 * f ** (p - 1));
        let angle = p === 0 ? Math.PI - 2 * i : Math.abs(2 * (i - r) + (p - 1) * (Math.PI - 2 * r)) % (2 * Math.PI);
        if (angle > Math.PI) angle = 2 * Math.PI - angle;
        energy[Math.min(size - 1, Math.floor((angle / Math.PI) * size))] += share / rays;
      }
    }
    const raw = Float64Array.from(energy, (e, j) => e / (2 * Math.PI * (Math.cos((j * Math.PI) / size) - Math.cos(((j + 1) * Math.PI) / size))));
    // Real drops wobble and differ in size: soften by about 1.6 degrees and add a little light from the side.
    const sigma = (1.6 / 180) * size;
    for (let j = 0; j < size; j++) {
      let sum = 0;
      let weight = 0;
      for (let d = -Math.ceil(3 * sigma); d <= 3 * sigma; d++) {
        const w = Math.exp((-0.5 * d * d) / (sigma * sigma));
        sum += w * raw[Math.abs(j + d) >= size ? 2 * size - 1 - (j + d) : Math.abs(j + d)];
        weight += w;
      }
      out[j * 4 + channel] = sum / weight + 0.006;
    }
  });
  for (let j = 0; j < size; j++) out[j * 4 + 3] = 1;
  return out;
}

export function phaseTexture(device: GPUDevice): GPUTexture {
  const texture = device.createTexture({ label: 'spray.phase', size: [PHASE_SIZE, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const half = Uint16Array.from(phaseTable(), (v) => DataUtils.toHalfFloat(v));
  device.queue.writeTexture({ texture }, half, { bytesPerRow: PHASE_SIZE * 8 }, [PHASE_SIZE, 1]);
  return texture;
}
