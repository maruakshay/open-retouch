/** Separable Lanczos-3 resampling in linear light (correct downscaling, no gamma darkening). */
import { newImg, type Img, type Plane } from './image.js';

const sinc = (x: number) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const lanczos3 = (x: number) => (Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0);

interface Taps {
  start: Int32Array;
  count: Int32Array;
  weights: Float32Array;
  stride: number;
}

function taps(src: number, dst: number): Taps {
  const scale = dst / src;
  const support = scale < 1 ? 3 / scale : 3;
  const stride = Math.ceil(support * 2) + 2;
  const start = new Int32Array(dst),
    count = new Int32Array(dst);
  const weights = new Float32Array(dst * stride);
  const f = scale < 1 ? scale : 1;
  for (let i = 0; i < dst; i++) {
    const center = (i + 0.5) / scale - 0.5;
    const lo = Math.max(0, Math.floor(center - support) + 1);
    const hi = Math.min(src - 1, Math.floor(center + support));
    let sum = 0,
      n = 0;
    for (let j = lo; j <= hi && n < stride; j++, n++) {
      const wgt = lanczos3((j - center) * f);
      weights[i * stride + n] = wgt;
      sum += wgt;
    }
    for (let k = 0; k < n; k++) weights[i * stride + k]! /= sum || 1;
    start[i] = lo;
    count[i] = n;
  }
  return { start, count, weights, stride };
}

/** Resize an RGB image to exactly `w`×`h`. */
export function resize(img: Img, w: number, h: number): Img {
  if (w === img.width && h === img.height) return img;
  const tx = taps(img.width, w),
    ty = taps(img.height, h);
  const mid = new Float32Array(w * img.height * 3);
  const s = img.data;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0;
      const st = tx.start[x]!,
        n = tx.count[x]!;
      for (let k = 0; k < n; k++) {
        const wt = tx.weights[x * tx.stride + k]!,
          p = (y * img.width + st + k) * 3;
        r += s[p]! * wt;
        g += s[p + 1]! * wt;
        b += s[p + 2]! * wt;
      }
      const o = (y * w + x) * 3;
      mid[o] = r;
      mid[o + 1] = g;
      mid[o + 2] = b;
    }
  }
  const out = newImg(w, h);
  for (let y = 0; y < h; y++) {
    const st = ty.start[y]!,
      n = ty.count[y]!;
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let k = 0; k < n; k++) {
        const wt = ty.weights[y * ty.stride + k]!,
          p = ((st + k) * w + x) * 3;
        r += mid[p]! * wt;
        g += mid[p + 1]! * wt;
        b += mid[p + 2]! * wt;
      }
      const o = (y * w + x) * 3;
      out.data[o] = r;
      out.data[o + 1] = g;
      out.data[o + 2] = b;
    }
  }
  return out;
}

/** Resize a single plane (masks, alpha) with the same filter. */
export function resizePlane(a: Plane, sw: number, sh: number, w: number, h: number): Plane {
  if (sw === w && sh === h) return a;
  const img: Img = { width: sw, height: sh, data: new Float32Array(sw * sh * 3) };
  for (let i = 0; i < sw * sh; i++) img.data[i * 3] = a[i]!;
  const r = resize(img, w, h);
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = r.data[i * 3]!;
  return out;
}

/** Crop a pixel rectangle (clamped to the image). */
export function cropImg(img: Img, x: number, y: number, w: number, h: number): Img {
  const x0 = Math.max(0, Math.round(x)),
    y0 = Math.max(0, Math.round(y));
  const cw = Math.max(1, Math.min(img.width - x0, Math.round(w)));
  const ch = Math.max(1, Math.min(img.height - y0, Math.round(h)));
  const out = newImg(cw, ch);
  for (let yy = 0; yy < ch; yy++) {
    const from = ((y0 + yy) * img.width + x0) * 3;
    out.data.set(img.data.subarray(from, from + cw * 3), yy * cw * 3);
  }
  return out;
}
