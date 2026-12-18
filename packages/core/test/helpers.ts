import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { color, decode, type Img } from '@openretouch/core';

export const tmp = () => mkdtemp(path.join(tmpdir(), 'openretouch-core-'));

/** Write an 8-bit sRGB PNG from a per-pixel function returning 0–255 RGB. */
export async function writePng(
  file: string,
  w: number,
  h: number,
  px: (x: number, y: number) => [number, number, number],
) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) buf.set(px(x, y), (y * w + x) * 3);
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toFile(file);
  return file;
}

/** Mean ΔE2000 between two working-space images of the same size. */
export function meanDeltaE(a: Img, b: Img): number {
  let s = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    const la = color.toLab(a.data[i * 3]!, a.data[i * 3 + 1]!, a.data[i * 3 + 2]!);
    const lb = color.toLab(b.data[i * 3]!, b.data[i * 3 + 1]!, b.data[i * 3 + 2]!);
    s += color.deltaE2000(la, lb);
  }
  return s / n;
}

/** Working-space RGB of one pixel. */
export const px = (img: Img, x: number, y: number) => {
  const i = (y * img.width + x) * 3;
  return [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!] as const;
};

export const decodeFile = async (file: string) => (await decode(file)).img;
