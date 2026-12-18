/** Drawing helpers for layers: gradients, distance fields, affine and perspective placement. */
import type { EditDocument } from '@openretouch/schema';
import { hexToWorking } from './color.js';
import { clamp01, newImg, samplePlane, type Img, type Plane } from './image.js';

type Layers = NonNullable<EditDocument['layers']>;
export type GradientDef = NonNullable<Extract<Layers[number], { type: 'fill' }>['gradient']>;
export type TransformDef = NonNullable<Extract<Layers[number], { type: 'image' }>['transform']>;

/** Pixels plus straight alpha, both canvas-sized. */
export interface Rgba {
  img: Img;
  alpha: Plane;
}

export const transparent = (w: number, h: number): Rgba => ({
  img: newImg(w, h),
  alpha: new Float32Array(w * h),
});

/** Fill a canvas with a gradient (color and alpha per pixel), in linear light. */
export function renderGradient(g: GradientDef, w: number, h: number): Rgba {
  const out = transparent(w, h);
  const stops = g.stops.map((s) => ({ at: s.at, c: hexToWorking(s.color), a: s.opacity ?? 1 }));
  const fx = g.from[0] * w,
    fy = g.from[1] * h,
    tx = g.to[0] * w,
    ty = g.to[1] * h;
  const vx = tx - fx,
    vy = ty - fy,
    len = Math.hypot(vx, vy) || 1,
    vv = len * len;
  const kind = g.kind ?? 'linear';
  const ang0 = Math.atan2(vy, vx);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x + 0.5 - fx,
        dy = y + 0.5 - fy;
      let t: number;
      switch (kind) {
        case 'radial':
          t = Math.hypot(dx, dy) / len;
          break;
        case 'angle': {
          let a = Math.atan2(dy, dx) - ang0;
          a = ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
          t = a / (2 * Math.PI);
          break;
        }
        case 'reflected':
          t = Math.abs((dx * vx + dy * vy) / vv);
          break;
        case 'diamond': {
          const ux = vx / len,
            uy = vy / len;
          t = (Math.abs(dx * ux + dy * uy) + Math.abs(-dx * uy + dy * ux)) / len;
          break;
        }
        default:
          t = (dx * vx + dy * vy) / vv;
      }
      t = clamp01(t);
      let k = 0;
      while (k < stops.length - 1 && t > stops[k + 1]!.at) k++;
      const s0 = stops[k]!,
        s1 = stops[Math.min(stops.length - 1, k + 1)]!;
      const f = s1.at > s0.at ? clamp01((t - s0.at) / (s1.at - s0.at)) : 0;
      const p = y * w + x;
      for (let c = 0; c < 3; c++) out.img.data[p * 3 + c] = s0.c[c]! + (s1.c[c]! - s0.c[c]!) * f;
      out.alpha[p] = s0.a + (s1.a - s0.a) * f;
    }
  return out;
}

/** Solid color over an alpha plane. */
export function solid(hex: string, alpha: Plane, w: number, h: number): Rgba {
  const [r, g, b] = hexToWorking(hex),
    img = newImg(w, h);
  for (let p = 0; p < w * h; p++) {
    img.data[p * 3] = r;
    img.data[p * 3 + 1] = g;
    img.data[p * 3 + 2] = b;
  }
  return { img, alpha };
}

/**
 * Euclidean distance (px) from each pixel to the nearest pixel where `inside` is true
 * (Felzenszwalb–Huttenlocher, exact).
 */
export function distanceTo(inside: (p: number) => boolean, w: number, h: number): Float32Array {
  const INF = 1e20,
    n = w * h,
    f = new Float64Array(n);
  for (let p = 0; p < n; p++) f[p] = inside(p) ? 0 : INF;
  const line = (get: (i: number) => number, set: (i: number, v: number) => void, len: number) => {
    const d = new Float64Array(len),
      v = new Int32Array(len),
      z = new Float64Array(len + 1),
      g = new Float64Array(len);
    for (let i = 0; i < len; i++) g[i] = get(i);
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = (g[q]! + q * q - (g[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
      while (s <= z[k]!) {
        k--;
        s = (g[q]! + q * q - (g[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1]! < q) k++;
      d[q] = (q - v[k]!) ** 2 + g[v[k]!]!;
    }
    for (let i = 0; i < len; i++) set(i, d[i]!);
  };
  for (let x = 0; x < w; x++)
    line(
      (i) => f[i * w + x]!,
      (i, val) => (f[i * w + x] = val),
      h,
    );
  for (let y = 0; y < h; y++)
    line(
      (i) => f[y * w + i]!,
      (i, val) => (f[y * w + i] = val),
      w,
    );
  const out = new Float32Array(n);
  for (let p = 0; p < n; p++) out[p] = Math.sqrt(f[p]!);
  return out;
}

/** Signed distance to a coverage plane's 0.5 edge: negative inside, positive outside. */
export function signedDistance(cov: Plane, w: number, h: number): Float32Array {
  const out = distanceTo((p) => cov[p]! >= 0.5, w, h);
  const inn = distanceTo((p) => cov[p]! < 0.5, w, h);
  for (let p = 0; p < out.length; p++) out[p] = out[p]! > 0 ? out[p]! - 0.5 : -(inn[p]! - 0.5);
  return out;
}

/** Coverage of a band [lo, hi] of signed distance, anti-aliased. */
export function band(sd: Float32Array, lo: number, hi: number): Plane {
  const out = new Float32Array(sd.length);
  for (let p = 0; p < sd.length; p++)
    out[p] = clamp01(Math.min(sd[p]! - lo + 0.5, hi - sd[p]! + 0.5));
  return out;
}

// --- placement ----------------------------------------------------------------------------------

/** Maps a canvas point (px) to source coordinates (px). */
export type InverseMap = (x: number, y: number) => [number, number];

/**
 * Free Transform as an inverse map. `natural` is the source size in canvas pixels at scale 1
 * (fit-inside for image layers, true size for text). Order: flip → scale → skew → rotate → move.
 */
export function transformMap(
  t: TransformDef | undefined,
  srcW: number,
  srcH: number,
  naturalScale: number,
  canvasW: number,
  canvasH: number,
): InverseMap {
  if (t?.corners) return perspectiveMap(t.corners, srcW, srcH, canvasW, canvasH);
  const sc = t?.scale ?? 1;
  const [sx0, sy0] = typeof sc === 'number' ? [sc, sc] : sc;
  const sx = sx0 * naturalScale * (t?.flip?.horizontal ? -1 : 1),
    sy = sy0 * naturalScale * (t?.flip?.vertical ? -1 : 1);
  const [kx, ky] = (t?.skew ?? [0, 0]).map((d) => Math.tan((d * Math.PI) / 180)) as [
    number,
    number,
  ];
  const rot = ((t?.rotate ?? 0) * Math.PI) / 180,
    c = Math.cos(rot),
    s = Math.sin(rot);
  const at = t?.at ?? [0.5, 0.5];
  const cx = at[0] * canvasW,
    cy = at[1] * canvasH;
  // Forward: p = R · K · S · (q − srcCenter) + at
  const a = sx,
    d = sy,
    b = kx * sy,
    e = ky * sx; // K·S = [[sx, kx*sy],[ky*sx, sy]]
  const m00 = c * a - s * e,
    m01 = c * b - s * d,
    m10 = s * a + c * e,
    m11 = s * b + c * d;
  const det = m00 * m11 - m01 * m10 || 1e-12;
  const i00 = m11 / det,
    i01 = -m01 / det,
    i10 = -m10 / det,
    i11 = m00 / det;
  return (x, y) => {
    const dx = x - cx,
      dy = y - cy;
    return [i00 * dx + i01 * dy + srcW / 2, i10 * dx + i11 * dy + srcH / 2];
  };
}

/** Homography from the source rectangle to four canvas corners (TL, TR, BR, BL), inverted. */
function perspectiveMap(
  corners: readonly (readonly [number, number])[],
  srcW: number,
  srcH: number,
  cw: number,
  ch: number,
): InverseMap {
  const dst = corners.map(([x, y]) => [x * cw, y * ch] as const);
  const src = [
    [0, 0],
    [srcW, 0],
    [srcW, srcH],
    [0, srcH],
  ] as const;
  // Solve for H mapping canvas → source directly (8 unknowns).
  const A: number[][] = [],
    B: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i]!,
      [u, v] = src[i]!;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    B.push(v);
  }
  const h = solve(A, B);
  return (x, y) => {
    const wq = h[6]! * x + h[7]! * y + 1;
    return [(h[0]! * x + h[1]! * y + h[2]!) / wq, (h[3]! * x + h[4]! * y + h[5]!) / wq];
  };
}

/** Gaussian elimination with partial pivoting. */
export function solve(A: number[][], B: number[]): number[] {
  const n = B.length,
    M = A.map((row, i) => [...row, B[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const d = M[c]![c]! || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / d;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / (row[i]! || 1e-12));
}

/** Place a source (RGB + alpha) on the canvas through an inverse map, bilinear. */
export function place(src: Rgba, map: InverseMap, cw: number, ch: number): Rgba {
  const sw = src.img.width,
    sh = src.img.height,
    out = transparent(cw, ch);
  const [R, G, B] = [0, 1, 2].map((c) => {
    const pl = new Float32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) pl[i] = src.img.data[i * 3 + c]! * src.alpha[i]!; // premultiply
    return pl;
  }) as [Plane, Plane, Plane];
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) {
      const [u, v] = map(x + 0.5, y + 0.5);
      const sx = u - 0.5,
        sy = v - 0.5;
      if (sx < -1 || sy < -1 || sx > sw || sy > sh) continue;
      // Fade the outermost half pixel so edges are anti-aliased.
      const edge = clamp01(Math.min(sx + 1, sy + 1, sw - sx, sh - sy));
      const a = samplePlane(src.alpha, sw, sh, sx, sy) * edge;
      if (a <= 1e-5) continue;
      const p = y * cw + x;
      out.alpha[p] = a;
      out.img.data[p * 3] = (samplePlane(R, sw, sh, sx, sy) * edge) / a;
      out.img.data[p * 3 + 1] = (samplePlane(G, sw, sh, sx, sy) * edge) / a;
      out.img.data[p * 3 + 2] = (samplePlane(B, sw, sh, sx, sy) * edge) / a;
    }
  return out;
}
