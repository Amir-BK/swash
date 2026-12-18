/** 32 bit float stereo WAV, so the analysis sees exactly what the engine produced. */
export function encodeWav(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + left.length * 8);
  const v = new DataView(bytes.buffer);
  const text = (at: number, s: string): void => { for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i); };
  text(0, 'RIFF');
  v.setUint32(4, bytes.length - 8, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 8, true);
  v.setUint16(32, 8, true);
  v.setUint16(34, 32, true);
  text(36, 'data');
  v.setUint32(40, left.length * 8, true);
  for (let i = 0; i < left.length; i++) {
    v.setFloat32(44 + i * 8, left[i], true);
    v.setFloat32(48 + i * 8, right[i], true);
  }
  return bytes;
}
