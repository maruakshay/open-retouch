/** Float32 image buffers and the small numeric toolkit every op shares. */

/** RGB interleaved, linear Rec.2020 (D2). Values may leave 0–1. */
export interface Img {
  width: number;
  height: number;
  data: Float32Array;
}

/** A single-channel float plane (masks, luminance, alpha). */
export type Plane = Float32Array;

export const newImg = (width: number, height: number): Img => ({
  width,
  height,
  data: new Float32Array(width * height * 3),
});

export const cloneImg = (img: Img): Img => ({
  width: img.width,
  height: img.height,
  data: img.data.slice(),
});

export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** Stable error with the CLI's error shape: `code`, `message`, optional `path` and `hint`. */
export class RenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = 'RenderError';
  }
}

/**
 * Box blur of radius `r` (pixels), `passes` times. Three passes approximate a Gaussian.
 * Edges are clamped. Works in place on a copy and returns it.
 */
export function boxBlur(src: Plane, w: number, h: number, r: number, passes = 3): Plane {
  const radius = Math.max(0, Math.round(r));
  const a = src.slice();
  if (radius === 0) return a;
  const b = new Float32Array(a.length);
  const win = 2 * radius + 1;
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let k = -radius; k <= radius; k++) acc += a[row + Math.min(w - 1, Math.max(0, k))]!;
      for (let x = 0; x < w; x++) {
        b[row + x] = acc / win;
        acc += a[row + Math.min(w - 1, x + radius + 1)]! - a[row + Math.max(0, x - radius)]!;
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) acc += b[Math.min(h - 1, Math.max(0, k)) * w + x]!;
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc / win;
        acc += b[Math.min(h - 1, y + radius + 1) * w + x]! - b[Math.max(0, y - radius) * w + x]!;
      }
    }
  }
  return a;
}

/** Gaussian blur with standard deviation `sigma` (pixels), via three box passes. */
export function gaussian(src: Plane, w: number, h: number, sigma: number): Plane {
  if (sigma <= 0.3) return src.slice();
  const r = (Math.sqrt(4 * sigma * sigma + 1) - 1) / 2;
  return boxBlur(src, w, h, r, 3);
}

/** Split interleaved RGB into three planes. */
export function planes(img: Img): [Plane, Plane, Plane] {
  const n = img.width * img.height;
  const r = new Float32Array(n),
    g = new Float32Array(n),
    b = new Float32Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) {
    r[i] = d[i * 3]!;
    g[i] = d[i * 3 + 1]!;
    b[i] = d[i * 3 + 2]!;
  }
  return [r, g, b];
}

export function fromPlanes(w: number, h: number, [r, g, b]: [Plane, Plane, Plane]): Img {
  const img = newImg(w, h);
  for (let i = 0; i < w * h; i++) {
    img.data[i * 3] = r[i]!;
    img.data[i * 3 + 1] = g[i]!;
    img.data[i * 3 + 2] = b[i]!;
  }
  return img;
}

/** Bilinear sample of a plane at fractional pixel coordinates (edges clamped). */
export function samplePlane(a: Plane, w: number, h: number, x: number, y: number): number {
  const xc = Math.min(w - 1.0001, Math.max(0, x)),
    yc = Math.min(h - 1.0001, Math.max(0, y));
  const x0 = Math.floor(xc),
    y0 = Math.floor(yc),
    fx = xc - x0,
    fy = yc - y0,
    p = y0 * w + x0;
  const x1 = w > 1 ? 1 : 0,
    y1 = h > 1 ? w : 0;
  return (
    a[p]! * (1 - fx) * (1 - fy) +
    a[p + x1]! * fx * (1 - fy) +
    a[p + y1]! * (1 - fx) * fy +
    a[p + x1 + y1]! * fx * fy
  );
}

/** Deterministic PRNG (mulberry32) for grain and dissolve. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
