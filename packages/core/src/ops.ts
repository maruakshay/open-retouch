/**
 * The 19 adjustment ops. Each returns the step's full-strength result; the caller applies the
 * mask, opacity and blend mode. Domains follow D2: exposure, white balance and blurs in linear
 * light; curves, levels, contrast, HSL, grading and LUTs in the perceptual encoding.
 */
import type { EditDocument } from '@openretouch/schema';
import {
  apply3,
  fromOklab,
  fromPerceptual,
  hexToWorking,
  luma,
  REC2020_TO_SRGB,
  SRGB_TO_REC2020,
  srgbDecode,
  srgbEncode,
  toOklab,
  toPerceptual,
} from './color.js';
import {
  boxBlur,
  clamp01,
  cloneImg,
  gaussian,
  newImg,
  rng,
  smoothstep,
  type Img,
  type Plane,
} from './image.js';
import { applyLut, type Lut } from './lut.js';

export type StepDef = NonNullable<EditDocument['steps']>[number];
type Of<K extends StepDef['op']> = Extract<StepDef, { op: K }>;

export interface OpContext {
  /** Long edge of the image being rendered (proxy or full). */
  long: number;
  /** Long edge of the full-resolution source (sharpen radius is in full-res pixels). */
  fullLong: number;
  /** LUTs loaded before rendering, by the path written in the step. */
  luts: Map<string, Lut>;
}

type PixelFn = (r: number, g: number, b: number, p: number) => [number, number, number];

/** Map every pixel; in 'per' space the function sees and returns perceptual values (clamped 0–1). */
function mapPixels(img: Img, fn: PixelFn, space: 'lin' | 'per' = 'lin'): Img {
  const out = newImg(img.width, img.height),
    s = img.data,
    d = out.data;
  const n = img.width * img.height;
  for (let p = 0; p < n; p++) {
    const i = p * 3;
    let r = s[i]!,
      g = s[i + 1]!,
      b = s[i + 2]!;
    if (space === 'per') {
      r = toPerceptual(r);
      g = toPerceptual(g);
      b = toPerceptual(b);
    }
    let [nr, ng, nb] = fn(r, g, b, p);
    if (space === 'per') {
      nr = fromPerceptual(clamp01(nr));
      ng = fromPerceptual(clamp01(ng));
      nb = fromPerceptual(clamp01(nb));
    }
    d[i] = nr;
    d[i + 1] = ng;
    d[i + 2] = nb;
  }
  return out;
}

/** Perceptual luminance plane. */
function lumaPerceptual(img: Img): Plane {
  const n = img.width * img.height,
    d = img.data,
    out = new Float32Array(n);
  for (let p = 0; p < n; p++)
    out[p] = clamp01(toPerceptual(luma(d[p * 3]!, d[p * 3 + 1]!, d[p * 3 + 2]!)));
  return out;
}

/** Scale each pixel's RGB so its perceptual luminance becomes `target[p]` (keeps hue and ratios). */
function withLuminance(img: Img, lum: Plane, target: (p: number, Lp: number) => number): Img {
  return mapPixels(
    img,
    (r, g, b, p) => {
      const Lp = lum[p]!,
        Ln = clamp01(target(p, Lp)),
        k = Lp > 1e-4 ? Ln / Lp : 1;
      return [r * k, g * k, b * k];
    },
    'per',
  );
}

// --- curves -----------------------------------------------------------------------------------

/** Monotone cubic (Fritsch–Carlson) through the points, as a 4096-entry table on 0–1. */
export function curveTable(pts: readonly (readonly [number, number])[]): (v: number) => number {
  const n = pts.length,
    xs = pts.map((p) => p[0]),
    ys = pts.map((p) => p[1]);
  const dx = xs.slice(1).map((x, i) => x - xs[i]!),
    m = ys.slice(1).map((y, i) => (y - ys[i]!) / dx[i]!);
  const t = new Array<number>(n);
  t[0] = m[0]!;
  t[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1]! * m[i]! <= 0 ? 0 : (m[i - 1]! + m[i]!) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = t[i + 1] = 0;
      continue;
    }
    const a = t[i]! / m[i]!,
      b = t[i + 1]! / m[i]!,
      h = a * a + b * b;
    if (h > 9) {
      const k = 3 / Math.sqrt(h);
      t[i] = k * a * m[i]!;
      t[i + 1] = k * b * m[i]!;
    }
  }
  const N = 4096,
    table = new Float32Array(N + 1);
  for (let j = 0; j <= N; j++) {
    const x = j / N;
    let y: number;
    if (x <= xs[0]!) y = ys[0]!;
    else if (x >= xs[n - 1]!) y = ys[n - 1]!;
    else {
      let k = 0;
      while (x > xs[k + 1]!) k++;
      const hh = dx[k]!,
        u = (x - xs[k]!) / hh;
      const h00 = 2 * u ** 3 - 3 * u ** 2 + 1,
        h10 = u ** 3 - 2 * u ** 2 + u,
        h01 = -2 * u ** 3 + 3 * u ** 2,
        h11 = u ** 3 - u ** 2;
      y = h00 * ys[k]! + h10 * hh * t[k]! + h01 * ys[k + 1]! + h11 * hh * t[k + 1]!;
    }
    table[j] = clamp01(y);
  }
  return (v) => {
    const x = clamp01(v) * N,
      i = Math.floor(x),
      f = x - i;
    return i >= N ? table[N]! : table[i]! + (table[i + 1]! - table[i]!) * f;
  };
}

// --- HSL ranges -------------------------------------------------------------------------------

const RANGE_CENTERS = {
  red: 0,
  orange: 30,
  yellow: 60,
  green: 120,
  aqua: 180,
  blue: 240,
  purple: 275,
  magenta: 315,
} as const;
type RangeName = keyof typeof RANGE_CENTERS;
const RANGE_ORDER = Object.keys(RANGE_CENTERS) as RangeName[];

/** Tent weights of an HSV hue over the 8 ranges (they sum to 1). */
function rangeWeights(hue: number): [RangeName, number][] {
  const out: [RangeName, number][] = [];
  for (let k = 0; k < RANGE_ORDER.length; k++) {
    const a = RANGE_CENTERS[RANGE_ORDER[k]!],
      b = k + 1 < RANGE_ORDER.length ? RANGE_CENTERS[RANGE_ORDER[k + 1]!] : 360;
    if (hue >= a && hue < b) {
      const t = (hue - a) / (b - a);
      out.push([RANGE_ORDER[k]!, 1 - t], [RANGE_ORDER[(k + 1) % RANGE_ORDER.length]!, t]);
      break;
    }
  }
  return out;
}

function hsvHue(r: number, g: number, b: number): [number, number] {
  const mx = Math.max(r, g, b),
    mn = Math.min(r, g, b),
    d = mx - mn;
  if (d <= 1e-6) return [0, 0];
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, mx > 0 ? d / mx : 0];
}

// --- ops --------------------------------------------------------------------------------------

const exposure = (img: Img, s: Of<'exposure'>) => {
  const k = 2 ** s.ev;
  return mapPixels(img, (r, g, b) => [r * k, g * k, b * k]);
};

const contrast = (img: Img, s: Of<'contrast'>) => {
  const a = s.amount / 100;
  const f = (v: number) => {
    const c = v - 0.5;
    return 0.5 + c * (1 + a) - a * c * Math.abs(c);
  };
  return mapPixels(img, (r, g, b) => [f(r), f(g), f(b)], 'per');
};

function highlightsShadows(img: Img, s: Of<'highlights-shadows'>, ctx: OpContext) {
  const h = (s.highlights ?? 0) / 100,
    sh = (s.shadows ?? 0) / 100;
  const lum = lumaPerceptual(img),
    base = boxBlur(lum, img.width, img.height, ctx.long * 0.01);
  return withLuminance(img, lum, (p, Lp) => {
    const Lb = base[p]!;
    return (
      Lp +
      h * 0.45 * smoothstep(0.45, 1, Lb) * Lb +
      sh * 0.45 * (1 - smoothstep(0, 0.55, Lb)) * (1 - Lb)
    );
  });
}

function whitesBlacks(img: Img, s: Of<'whites-blacks'>) {
  const wv = (s.whites ?? 0) / 100,
    bv = (s.blacks ?? 0) / 100;
  const lum = lumaPerceptual(img);
  return withLuminance(
    img,
    lum,
    (_p, Lp) =>
      Lp +
      wv * 0.25 * smoothstep(0.5, 1, Lp) * (wv > 0 ? 1 : Lp) +
      bv * 0.25 * (1 - smoothstep(0, 0.5, Lp)) * (bv > 0 ? 1 - Lp : 1),
  );
}

function levels(img: Img, s: Of<'levels'>) {
  const ib = s.inputBlack ?? 0,
    iw = s.inputWhite ?? 1,
    g = s.gamma ?? 1,
    ob = s.outputBlack ?? 0,
    ow = s.outputWhite ?? 1;
  const f = (v: number) => clamp01((v - ib) / (iw - ib)) ** (1 / g) * (ow - ob) + ob;
  const ch = s.channel ?? 'rgb';
  return mapPixels(
    img,
    (r, gg, b) => [
      ch === 'rgb' || ch === 'r' ? f(r) : r,
      ch === 'rgb' || ch === 'g' ? f(gg) : gg,
      ch === 'rgb' || ch === 'b' ? f(b) : b,
    ],
    'per',
  );
}

function curves(img: Img, s: Of<'curves'>) {
  const id = (v: number) => v;
  const f = s.rgb ? curveTable(s.rgb) : id,
    fr = s.r ? curveTable(s.r) : id,
    fg = s.g ? curveTable(s.g) : id,
    fb = s.b ? curveTable(s.b) : id;
  return mapPixels(img, (r, g, b) => [fr(f(r)), fg(f(g)), fb(f(b))], 'per');
}

function whiteBalance(img: Img, s: Of<'white-balance'>) {
  let gr = 1,
    gg = 1,
    gb = 1;
  if (s.neutral) {
    const [x0, y0, x1, y1] = s.neutral,
      w = img.width,
      h = img.height;
    let r = 0,
      g = 0,
      b = 0,
      c = 0;
    for (let y = Math.floor(y0 * h); y < Math.min(h, Math.ceil(y1 * h)); y++)
      for (let x = Math.floor(x0 * w); x < Math.min(w, Math.ceil(x1 * w)); x++) {
        const i = (y * w + x) * 3;
        r += img.data[i]!;
        g += img.data[i + 1]!;
        b += img.data[i + 2]!;
        c++;
      }
    if (c > 0 && r > 0 && g > 0 && b > 0) {
      const L = luma(r, g, b);
      gr = L / r;
      gg = L / g;
      gb = L / b;
    }
  }
  const t = (s.temperature ?? 0) / 100,
    ti = (s.tint ?? 0) / 100;
  const kr = gr * 2 ** (0.5 * t),
    kg = gg * 2 ** (-0.35 * ti),
    kb = gb * 2 ** (-0.5 * t);
  return mapPixels(img, (r, g, b) => [r * kr, g * kg, b * kb]);
}

function hsl(img: Img, s: Of<'hsl'>) {
  const adj = s.ranges;
  return mapPixels(img, (r, g, b) => {
    const [hue, sv] = hsvHue(toPerceptual(r), toPerceptual(g), toPerceptual(b));
    const colorful = smoothstep(0.02, 0.12, sv);
    if (colorful <= 0) return [r, g, b];
    let dh = 0,
      ds = 0,
      dl = 0;
    for (const [name, wgt] of rangeWeights(hue)) {
      const a = adj[name];
      if (!a) continue;
      dh += wgt * (a.hue ?? 0);
      ds += wgt * (a.saturation ?? 0);
      dl += wgt * (a.luminance ?? 0);
    }
    if (!dh && !ds && !dl) return [r, g, b];
    const [L, A, B] = toOklab(r, g, b);
    const C = Math.hypot(A, B),
      H = Math.atan2(B, A) + ((dh / 100) * 30 * colorful * Math.PI) / 180;
    const C2 = C * Math.max(0, 1 + (ds / 100) * colorful);
    const L2 = L * (1 + (dl / 100) * 0.35 * colorful);
    return fromOklab(L2, C2 * Math.cos(H), C2 * Math.sin(H));
  });
}

function vibrance(img: Img, s: Of<'vibrance'>) {
  const vb = (s.vibrance ?? 0) / 100,
    sa = (s.saturation ?? 0) / 100;
  return mapPixels(
    img,
    (r, g, b) => {
      const mx = Math.max(r, g, b),
        mn = Math.min(r, g, b),
        st = mx > 0 ? (mx - mn) / mx : 0;
      // Skin protection: orange hues get half the vibrance.
      const [hue] = hsvHue(r, g, b);
      const skin = hue > 10 && hue < 50 ? 0.5 : 1;
      const k = 1 + sa + vb * skin * (1 - st);
      const l = luma(r, g, b);
      return [l + (r - l) * k, l + (g - l) * k, l + (b - l) * k];
    },
    'per',
  );
}

function lut(img: Img, s: Of<'lut'>, ctx: OpContext) {
  const table = ctx.luts.get(s.file);
  if (!table) throw new Error(`LUT "${s.file}" was not loaded`);
  return mapPixels(img, (r, g, b) => {
    const [sr, sg, sb] = apply3(REC2020_TO_SRGB, r, g, b);
    const [or, og, ob] = applyLut(
      table,
      clamp01(srgbEncode(sr)),
      clamp01(srgbEncode(sg)),
      clamp01(srgbEncode(sb)),
    );
    return apply3(SRGB_TO_REC2020, srgbDecode(or), srgbDecode(og), srgbDecode(ob));
  });
}

function vignette(img: Img, s: Of<'vignette'>, ctx: OpContext) {
  const a = s.amount / 100,
    f = s.feather ?? 0.5,
    mid = s.midpoint ?? 0.5,
    round = (s.roundness ?? 0) / 100;
  const w = img.width,
    h = img.height;
  const start = mid * 2 * (1 - f),
    end = start + f * 1.2;
  const cw = w / ctx.long,
    chh = h / ctx.long,
    corner = Math.hypot(cw, chh);
  const p = round < 0 ? 2 - round * 6 : 2;
  return mapPixels(img, (r, g, b, i) => {
    const x = (i % w) + 0.5,
      y = Math.floor(i / w) + 0.5;
    const fx = Math.abs(x / w - 0.5) * 2,
      fy = Math.abs(y / h - 0.5) * 2;
    const dFrame = (fx ** p + fy ** p) ** (1 / p) / 2 ** (1 / p);
    const dCirc = Math.hypot((x - w / 2) / (ctx.long / 2), (y - h / 2) / (ctx.long / 2)) / corner;
    const d = round > 0 ? dFrame + (dCirc - dFrame) * round : dFrame;
    const k = 1 + a * smoothstep(start, end, d);
    return [r * k, g * k, b * k];
  });
}

function localContrast(img: Img, amount: number, radiusPx: number, midtonesOnly: boolean) {
  const lum = lumaPerceptual(img),
    bl = boxBlur(lum, img.width, img.height, radiusPx);
  return withLuminance(img, lum, (p, Lp) => {
    const mid = midtonesOnly ? 1 - Math.abs(2 * Lp - 1) : 1;
    return Lp + amount * 0.8 * mid * (Lp - bl[p]!);
  });
}

function dehaze(img: Img, s: Of<'dehaze'>, ctx: OpContext) {
  const amt = s.amount / 100,
    w = img.width,
    h = img.height,
    n = w * h,
    d = img.data;
  const dark = new Float32Array(n);
  for (let p = 0; p < n; p++) dark[p] = Math.min(d[p * 3]!, d[p * 3 + 1]!, d[p * 3 + 2]!);
  const darkB = boxBlur(dark, w, h, Math.max(2, ctx.long * 0.01), 2);
  // Atmospheric light: mean color of the haziest 0.1% (largest dark channel).
  const sorted = Float32Array.from(darkB).sort();
  const thr = sorted[Math.floor(n * 0.999)] ?? 1;
  let A = [0, 0, 0],
    c = 0;
  for (let p = 0; p < n; p++)
    if (darkB[p]! >= thr) {
      A = [A[0]! + d[p * 3]!, A[1]! + d[p * 3 + 1]!, A[2]! + d[p * 3 + 2]!];
      c++;
    }
  A = A.map((v) => Math.max(1e-3, v / Math.max(1, c)));
  const Amax = Math.max(...A);
  return mapPixels(img, (r, g, b, p) => {
    if (amt >= 0) {
      const t = Math.max(0.15, 1 - 0.95 * amt * (darkB[p]! / Amax));
      return [(r - A[0]!) / t + A[0]!, (g - A[1]!) / t + A[1]!, (b - A[2]!) / t + A[2]!];
    }
    const k = -amt * 0.6;
    return [r + (A[0]! - r) * k, g + (A[1]! - g) * k, b + (A[2]! - b) * k];
  });
}

function hueRgb(hue: number): [number, number, number] {
  const f = (n: number) => {
    const k = (n + hue / 30) % 12;
    return 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

function colorGrade(img: Img, s: Of<'color-grade'>) {
  const bl = (s.blending ?? 50) / 100,
    bal = (s.balance ?? 0) / 100;
  type Wheel = NonNullable<Of<'color-grade'>['shadows']>;
  const zone = (wh?: Wheel) =>
    wh ? hueRgb(wh.hue).map((c) => (c - 0.5) * (wh.saturation / 100) * 0.35) : [0, 0, 0];
  const lumOf = (wh?: Wheel) => ((wh?.luminance ?? 0) / 100) * 0.15;
  const zs = zone(s.shadows),
    zm = zone(s.midtones),
    zh = zone(s.highlights),
    zg = zone(s.global);
  const ls = lumOf(s.shadows),
    lm = lumOf(s.midtones),
    lh = lumOf(s.highlights),
    lg = lumOf(s.global);
  return mapPixels(
    img,
    (r, g, b) => {
      const l = luma(r, g, b);
      const ws = 1 - smoothstep(0, 0.35 + 0.3 * bl + 0.2 * bal, l);
      const wh = smoothstep(0.65 - 0.3 * bl + 0.2 * bal, 1, l);
      const wm = Math.max(0, 1 - ws - wh);
      const dl = ws * ls + wm * lm + wh * lh + lg;
      return [r, g, b].map((v, c) => v + ws * zs[c]! + wm * zm[c]! + wh * zh[c]! + zg[c]! + dl) as [
        number,
        number,
        number,
      ];
    },
    'per',
  );
}

function sharpen(img: Img, s: Of<'sharpen'>, ctx: OpContext) {
  const radius = Math.max(0.3, (s.radius ?? 1) * (ctx.long / ctx.fullLong));
  const amt = s.amount / 100,
    thr = s.threshold ?? 0;
  const lum = lumaPerceptual(img),
    bl = gaussian(lum, img.width, img.height, radius);
  return withLuminance(img, lum, (p, Lp) => {
    const dd = Lp - bl[p]!;
    return Math.abs(dd) < thr ? Lp : Lp + amt * dd;
  });
}

function noiseReduction(img: Img, s: Of<'noise-reduction'>, ctx: OpContext) {
  const w = img.width,
    h = img.height,
    n = w * h,
    scale = ctx.long / 2000;
  let out = img;
  const lumAmt = (s.luminance ?? 0) / 100,
    colAmt = (s.color ?? 0) / 100,
    detail = (s.detail ?? 50) / 100;
  if (lumAmt > 0) {
    const lum = lumaPerceptual(img);
    const r = Math.max(1, (1 + lumAmt * 4) * scale),
      eps = lumAmt * lumAmt * 0.004 + 1e-5;
    const sm = guidedRefineSelf(lum, w, h, r, eps);
    const target = new Float32Array(n);
    for (let p = 0; p < n; p++) target[p] = sm[p]! + (lum[p]! - sm[p]!) * detail * 0.5;
    out = withLuminance(img, lum, (p) => target[p]!);
  }
  if (colAmt > 0) {
    const L = new Float32Array(n),
      A = new Float32Array(n),
      B = new Float32Array(n),
      d = out.data;
    for (let p = 0; p < n; p++)
      [L[p], A[p], B[p]] = toOklab(d[p * 3]!, d[p * 3 + 1]!, d[p * 3 + 2]!);
    const sig = Math.max(0.5, colAmt * 0.004 * ctx.long);
    const As = gaussian(A, w, h, sig),
      Bs = gaussian(B, w, h, sig);
    const res = newImg(w, h);
    for (let p = 0; p < n; p++) {
      const [r, g, b] = fromOklab(L[p]!, As[p]!, Bs[p]!);
      res.data[p * 3] = r;
      res.data[p * 3 + 1] = g;
      res.data[p * 3 + 2] = b;
    }
    out = res;
  }
  return out === img ? cloneImg(img) : out;
}

/** Self-guided filter on one plane (edge-preserving smoothing). */
function guidedRefineSelf(p: Plane, w: number, h: number, r: number, eps: number): Plane {
  const box = (x: Plane) => boxBlur(x, w, h, r, 1);
  const n = w * h,
    mp = box(p),
    sq = new Float32Array(n);
  for (let i = 0; i < n; i++) sq[i] = p[i]! * p[i]!;
  const msq = box(sq),
    A = new Float32Array(n),
    B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = msq[i]! - mp[i]! * mp[i]!,
      a = v / (v + eps);
    A[i] = a;
    B[i] = mp[i]! - a * mp[i]!;
  }
  const mA = box(A),
    mB = box(B),
    q = new Float32Array(n);
  for (let i = 0; i < n; i++) q[i] = mA[i]! * p[i]! + mB[i]!;
  return q;
}

function grain(img: Img, s: Of<'grain'>, ctx: OpContext) {
  const w = img.width,
    h = img.height,
    n = w * h,
    rand = rng(s.seed ?? 1);
  const size = (s.size ?? 25) / 100,
    rough = (s.roughness ?? 50) / 100,
    amp = (s.amount / 100) * 0.12;
  const noise = new Float32Array(n);
  for (let p = 0; p < n; p++) noise[p] = rand() + rand() + rand() - 1.5;
  const scale = ctx.long / 2000;
  const fine = gaussian(noise, w, h, (0.4 + size * 1.5) * scale);
  const coarse = gaussian(noise, w, h, (0.8 + size * 3) * scale);
  let sd = 0;
  for (let p = 0; p < n; p++) {
    noise[p] = fine[p]! * rough + coarse[p]! * (1 - rough);
    sd += noise[p]! * noise[p]!;
  }
  const norm = 1 / Math.sqrt(sd / n || 1);
  return mapPixels(
    img,
    (r, g, b, p) => {
      const l = luma(r, g, b),
        mid = 0.4 + 0.6 * (1 - Math.abs(2 * l - 1));
      const dd = noise[p]! * norm * amp * mid;
      return [r + dd, g + dd, b + dd];
    },
    'per',
  );
}

function fill(img: Img, s: Of<'fill'>) {
  const [r, g, b] = hexToWorking(s.color);
  return mapPixels(img, () => [r, g, b]);
}

/** Run one op at full strength. */
export function runOp(img: Img, step: StepDef, ctx: OpContext): Img {
  switch (step.op) {
    case 'exposure':
      return exposure(img, step);
    case 'contrast':
      return contrast(img, step);
    case 'highlights-shadows':
      return highlightsShadows(img, step, ctx);
    case 'whites-blacks':
      return whitesBlacks(img, step);
    case 'levels':
      return levels(img, step);
    case 'curves':
      return curves(img, step);
    case 'white-balance':
      return whiteBalance(img, step);
    case 'hsl':
      return hsl(img, step);
    case 'vibrance':
      return vibrance(img, step);
    case 'lut':
      return lut(img, step, ctx);
    case 'vignette':
      return vignette(img, step, ctx);
    case 'clarity':
      return localContrast(img, step.amount / 100, (step.radius ?? 0.01) * ctx.long, true);
    case 'texture':
      return localContrast(img, (step.amount / 100) * 0.75, Math.max(1, 0.0015 * ctx.long), false);
    case 'dehaze':
      return dehaze(img, step, ctx);
    case 'color-grade':
      return colorGrade(img, step);
    case 'sharpen':
      return sharpen(img, step, ctx);
    case 'noise-reduction':
      return noiseReduction(img, step, ctx);
    case 'grain':
      return grain(img, step, ctx);
    case 'fill':
      return fill(img, step);
  }
}
