/**
 * Color science for the working space (D2): linear Rec.2020, Float32, D65.
 *
 * - RGB ↔ XYZ matrices derived from primaries, so every output space uses the same math.
 * - Transfer curves: sRGB (also the "perceptual" encoding of the working space), Adobe RGB gamma.
 * - OkLab/OkLCh for hue, chroma and lightness edits; CIELAB + ΔE2000 for color-range masks.
 */

export type Mat3 = [number, number, number, number, number, number, number, number, number];
export type Vec3 = [number, number, number];
type XY = readonly [number, number];

export function mul3(a: Mat3, b: Mat3): Mat3 {
  const r = new Array<number>(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r[i * 3 + j] = a[i * 3]! * b[j]! + a[i * 3 + 1]! * b[3 + j]! + a[i * 3 + 2]! * b[6 + j]!;
  return r as Mat3;
}

export function inv3(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = -(d * i - f * g),
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    A / det,
    -(b * i - c * h) / det,
    (b * f - c * e) / det,
    B / det,
    (a * i - c * g) / det,
    -(a * f - c * d) / det,
    C / det,
    -(a * h - b * g) / det,
    (a * e - b * d) / det,
  ];
}

export const apply3 = (m: Mat3, r: number, g: number, b: number): Vec3 => [
  m[0] * r + m[1] * g + m[2] * b,
  m[3] * r + m[4] * g + m[5] * b,
  m[6] * r + m[7] * g + m[8] * b,
];

const xyToXyz = ([x, y]: XY): Vec3 => [x / y, 1, (1 - x - y) / y];

/** RGB → XYZ for the given primaries and white point (Y of white = 1). */
export function rgbToXyzMatrix(r: XY, g: XY, b: XY, white: XY): Mat3 {
  const [Xr, Yr, Zr] = xyToXyz(r),
    [Xg, Yg, Zg] = xyToXyz(g),
    [Xb, Yb, Zb] = xyToXyz(b);
  const P: Mat3 = [Xr, Xg, Xb, Yr, Yg, Yb, Zr, Zg, Zb];
  const [Sr, Sg, Sb] = apply3(inv3(P), ...xyToXyz(white));
  return [Xr * Sr, Xg * Sg, Xb * Sb, Yr * Sr, Yg * Sg, Yb * Sb, Zr * Sr, Zg * Sg, Zb * Sb];
}

export const D65: XY = [0.3127, 0.329];
export const D50_XYZ: Vec3 = [0.9642, 1, 0.8249];

export type TransferCurve =
  { kind: 'srgb' } | { kind: 'gamma'; gamma: number } | { kind: 'linear' };

export interface RgbSpace {
  id: 'rec2020' | 'srgb' | 'display-p3' | 'adobe-rgb';
  description: string;
  primaries: readonly [XY, XY, XY];
  white: XY;
  curve: TransferCurve;
}

export const SPACES: Record<RgbSpace['id'], RgbSpace> = {
  rec2020: {
    id: 'rec2020',
    description: 'openretouch Rec.2020 (sRGB tone curve)',
    primaries: [
      [0.708, 0.292],
      [0.17, 0.797],
      [0.131, 0.046],
    ],
    white: D65,
    curve: { kind: 'srgb' },
  },
  srgb: {
    id: 'srgb',
    description: 'openretouch sRGB',
    primaries: [
      [0.64, 0.33],
      [0.3, 0.6],
      [0.15, 0.06],
    ],
    white: D65,
    curve: { kind: 'srgb' },
  },
  'display-p3': {
    id: 'display-p3',
    description: 'openretouch Display P3',
    primaries: [
      [0.68, 0.32],
      [0.265, 0.69],
      [0.15, 0.06],
    ],
    white: D65,
    curve: { kind: 'srgb' },
  },
  'adobe-rgb': {
    id: 'adobe-rgb',
    description: 'openretouch Adobe RGB (1998) compatible',
    primaries: [
      [0.64, 0.33],
      [0.21, 0.71],
      [0.15, 0.06],
    ],
    white: D65,
    curve: { kind: 'gamma', gamma: 563 / 256 },
  },
};

export const spaceToXyz = (s: RgbSpace): Mat3 => rgbToXyzMatrix(...s.primaries, s.white);

export const REC2020_TO_XYZ = spaceToXyz(SPACES.rec2020);
export const XYZ_TO_REC2020 = inv3(REC2020_TO_XYZ);
/** Linear working space → linear target space (same D65 white, no adaptation needed). */
export const workingTo = (s: RgbSpace): Mat3 => mul3(inv3(spaceToXyz(s)), REC2020_TO_XYZ);
export const toWorking = (s: RgbSpace): Mat3 => inv3(workingTo(s));
export const REC2020_TO_SRGB = workingTo(SPACES.srgb);
export const SRGB_TO_REC2020 = inv3(REC2020_TO_SRGB);

/** Rec.2020 luminance weights (row Y of the RGB → XYZ matrix). */
export const LUMA: Vec3 = [REC2020_TO_XYZ[3], REC2020_TO_XYZ[4], REC2020_TO_XYZ[5]];
export const luma = (r: number, g: number, b: number) => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;

/** Bradford chromatic adaptation from `white` to D50 (for ICC profile colorants). */
export function bradfordToD50(white: XY): Mat3 {
  const MA: Mat3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
  const src = apply3(MA, ...xyToXyz(white));
  const dst = apply3(MA, ...D50_XYZ);
  const D: Mat3 = [dst[0] / src[0], 0, 0, 0, dst[1] / src[1], 0, 0, 0, dst[2] / src[2]];
  return mul3(inv3(MA), mul3(D, MA));
}

// --- transfer curves (sign-symmetric, so out-of-range values survive a round trip) -------------

export const srgbEncode = (v: number): number => {
  const a = Math.abs(v);
  const e = a <= 0.0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - 0.055;
  return v < 0 ? -e : e;
};
export const srgbDecode = (v: number): number => {
  const a = Math.abs(v);
  const d = a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4;
  return v < 0 ? -d : d;
};

export function encoder(c: TransferCurve): (v: number) => number {
  if (c.kind === 'srgb') return srgbEncode;
  if (c.kind === 'linear') return (v) => v;
  const g = 1 / c.gamma;
  return (v) => (v < 0 ? -((-v) ** g) : v ** g);
}
export function decoder(c: TransferCurve): (v: number) => number {
  if (c.kind === 'srgb') return srgbDecode;
  if (c.kind === 'linear') return (v) => v;
  const g = c.gamma;
  return (v) => (v < 0 ? -((-v) ** g) : v ** g);
}

/** Perceptual encoding of the working space (D2): the sRGB curve on Rec.2020 primaries. */
export const toPerceptual = srgbEncode;
export const fromPerceptual = srgbDecode;

/** 16-bit decode table for the perceptual curve: index = code value 0…65535. */
let decode16: Float32Array | undefined;
export function perceptualDecodeTable16(): Float32Array {
  if (!decode16) {
    decode16 = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) decode16[i] = srgbDecode(i / 65535);
  }
  return decode16;
}

// --- hex colors -----------------------------------------------------------------------------

/** `#rrggbb` (sRGB) → linear working-space RGB. */
export function hexToWorking(hex: string): Vec3 {
  const n = parseInt(hex.slice(1, 7), 16);
  const r = srgbDecode(((n >> 16) & 255) / 255);
  const g = srgbDecode(((n >> 8) & 255) / 255);
  const b = srgbDecode((n & 255) / 255);
  return apply3(SRGB_TO_REC2020, r, g, b);
}

// --- OkLab ------------------------------------------------------------------------------------

const OK_M1: Mat3 = [
  0.8189330101, 0.3618667424, -0.1288597137, 0.0329845436, 0.9293118715, 0.0361456387, 0.0482003018,
  0.2643662691, 0.633851707,
];
const OK_M2: Mat3 = [
  0.2104542553, 0.793617785, -0.0040720468, 1.9779984951, -2.428592205, 0.4505937099, 0.0259040371,
  0.7827717662, -0.808675766,
];
const W_TO_LMS = mul3(OK_M1, REC2020_TO_XYZ);
const LMS_TO_W = inv3(W_TO_LMS);
const OK_M2_INV = inv3(OK_M2);

/** Linear working RGB → OkLab [L, a, b]. */
export function toOklab(r: number, g: number, b: number): Vec3 {
  const [l, m, s] = apply3(W_TO_LMS, r, g, b);
  return apply3(OK_M2, Math.cbrt(l), Math.cbrt(m), Math.cbrt(s));
}
export function fromOklab(L: number, a: number, b: number): Vec3 {
  const [l, m, s] = apply3(OK_M2_INV, L, a, b);
  return apply3(LMS_TO_W, l * l * l, m * m * m, s * s * s);
}

// --- CIELAB + ΔE2000 -------------------------------------------------------------------------

const WHITE_XYZ = xyToXyz(D65);
const labF = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);

/** Linear working RGB → CIELAB (D65 reference white). */
export function toLab(r: number, g: number, b: number): Vec3 {
  const [X, Y, Z] = apply3(REC2020_TO_XYZ, r, g, b);
  const fx = labF(X / WHITE_XYZ[0]),
    fy = labF(Y),
    fz = labF(Z / WHITE_XYZ[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIEDE2000 color difference. */
export function deltaE2000(l1: Vec3, l2: Vec3): number {
  const [L1, a1, b1] = l1,
    [L2, a2, b2] = l2;
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1),
    C2 = Math.hypot(a2, b2),
    Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const ap1 = (1 + G) * a1,
    ap2 = (1 + G) * a2;
  const Cp1 = Math.hypot(ap1, b1),
    Cp2 = Math.hypot(ap2, b2);
  const hp = (b: number, a: number) => {
    if (a === 0 && b === 0) return 0;
    const h = Math.atan2(b, a) / rad;
    return h < 0 ? h + 360 : h;
  };
  const hp1 = hp(b1, ap1),
    hp2 = hp(b2, ap2);
  const dL = L2 - L1,
    dC = Cp2 - Cp1;
  let dh = 0;
  if (Cp1 * Cp2 !== 0) {
    dh = hp2 - hp1;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
  }
  const dH = 2 * Math.sqrt(Cp1 * Cp2) * Math.sin((dh * rad) / 2);
  const Lb = (L1 + L2) / 2,
    Cpb = (Cp1 + Cp2) / 2;
  let hb = hp1 + hp2;
  if (Cp1 * Cp2 !== 0) {
    if (Math.abs(hp1 - hp2) <= 180) hb /= 2;
    else hb = hp1 + hp2 < 360 ? (hb + 360) / 2 : (hb - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hb - 30) * rad) +
    0.24 * Math.cos(2 * hb * rad) +
    0.32 * Math.cos((3 * hb + 6) * rad) -
    0.2 * Math.cos((4 * hb - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hb - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cpb ** 7 / (Cpb ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lb - 50) ** 2) / Math.sqrt(20 + (Lb - 50) ** 2);
  const Sc = 1 + 0.045 * Cpb,
    Sh = 1 + 0.015 * Cpb * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh));
}
