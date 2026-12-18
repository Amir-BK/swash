// Top view of flow.z (red), speed (green, 3 m/s = full) and foam (blue)
import { writeFile } from 'node:fs/promises';
export default async ({ page, log, args }) => {
  const data = await page.evaluate(async (wait) => {
    const { lab } = window; const { world } = lab; const { device } = world; const n = world.water.size;
    world.advance(wait); await device.queue.onSubmittedWorkDone();
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const read = async (t) => { const row = n * 8; const b = device.createBuffer({ size: row * n, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); const e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [n, n]); device.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ); const a = b.getMappedRange().slice(0); b.destroy(); return a; };
    const F = new Uint16Array(await read(world.water.flow)); const Q = new Uint16Array(await read(world.water.foam.read));
    const c = document.createElement('canvas'); c.width = c.height = n; const x = c.getContext('2d'); const im = x.createImageData(n, n);
    for (let i = 0; i < n * n; i++) { const sp = Math.hypot(half(F[i * 4]), half(F[i * 4 + 1])); im.data[i * 4] = 255 * Math.min(1, half(F[i * 4 + 2])); im.data[i * 4 + 1] = 85 * sp; im.data[i * 4 + 2] = 120 * Math.min(1, half(Q[i * 4])); im.data[i * 4 + 3] = 255; }
    x.putImageData(im, 0, 0); return c.toDataURL('image/png').split(',')[1];
  }, Number(args.wait ?? 0));
  await writeFile(args.to ?? 'shots/spray/flow.png', Buffer.from(data, 'base64')); log('saved', args.to ?? 'shots/spray/flow.png');
};
