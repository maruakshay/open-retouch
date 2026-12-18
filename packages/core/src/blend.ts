/**
 * Photoshop's 27 blend modes (W3C Compositing and Blending formulas for the shared ones).
 * Like Photoshop, blending runs on gamma-encoded values: here the perceptual encoding of the
 * working space (D2). Normal blending is done in linear light by the caller.
 */
import { LUMA, fromPerceptual, toPerceptual } from './color.js';
import { clamp01, type Img, type Plane } from './image.js';

export type BlendMode =
  | 'normal'
  | 'dissolve'
  | 'darken'
  | 'multiply'
  | 'color-burn'
  | 'linear-burn'
  | 'darker-color'
  | 'lighten'
  | 'screen'
  | 'color-dodge'
  | 'linear-dodge'
  | 'lighter-color'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'vivid-light'
  | 'linear-light'
  | 'pin-light'
  | 'hard-mix'
  | 'difference'
  | 'exclusion'
  | 'subtract'
  | 'divide'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

type Sep = (b: number, s: number) => number;

const colorDodge: Sep = (b, s) => (b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s)));
const colorBurn: Sep = (b, s) => (b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s));
const hardLight: Sep = (b, s) => (s <= 0.5 ? b * 2 * s : 1 - (1 - b) * (1 - (2 * s - 1)));
const softLight: Sep = (b, s) => {
  if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
  const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
  return b + (2 * s - 1) * (d - b);
};

const SEPARABLE: Partial<Record<BlendMode, Sep>> = {
  normal: (_b, s) => s,
  dissolve: (_b, s) => s,
  darken: Math.min,
  multiply: (b, s) => b * s,
  'color-burn': colorBurn,
  'linear-burn': (b, s) => Math.max(0, b + s - 1),
  lighten: Math.max,
  screen: (b, s) => b + s - b * s,
  'color-dodge': colorDodge,
  'linear-dodge': (b, s) => Math.min(1, b + s),
  overlay: (b, s) => hardLight(s, b),
  'soft-light': softLight,
  'hard-light': hardLight,
  'vivid-light': (b, s) => (s <= 0.5 ? colorBurn(b, 2 * s) : colorDodge(b, 2 * s - 1)),
  'linear-light': (b, s) => clamp01(b + 2 * s - 1),
  'pin-light': (b, s) => (s <= 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)),
  'hard-mix': (b, s) => (b + s >= 1 ? 1 : 0),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  subtract: (b, s) => Math.max(0, b - s),
  divide: (b, s) => (s <= 0 ? (b > 0 ? 1 : 0) : Math.min(1, b / s)),
};

// --- non-separable helpers (W3C) --------------------------------------------------------------
type RGB = [number, number, number];
const lum = (c: RGB) => LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2];
function clipColor(c: RGB): RGB {
  const l = lum(c),
    n = Math.min(...c),
    x = Math.max(...c);
  let out = c;
  if (n < 0) out = out.map((v) => l + ((v - l) * l) / (l - n || 1e-9)) as RGB;
  if (x > 1) out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l || 1e-9)) as RGB;
  return out;
}
const setLum = (c: RGB, l: number): RGB => {
  const d = l - lum(c);
  return clipColor([c[0] + d, c[1] + d, c[2] + d]);
};
const sat = (c: RGB) => Math.max(...c) - Math.min(...c);
function setSat(c: RGB, s: number): RGB {
  const idx = [0, 1, 2].sort((a, b) => c[a]! - c[b]!);
  const [mn, md, mx] = idx as [number, number, number];
  const out: RGB = [0, 0, 0];
  if (c[mx]! > c[mn]!) {
    out[md] = ((c[md]! - c[mn]!) * s) / (c[mx]! - c[mn]!);
    out[mx] = s;
  }
  return out;
}

/** Blend one pixel (perceptual 0–1 values). */
export function blendPixel(mode: BlendMode, b: RGB, s: RGB): RGB {
  const f = SEPARABLE[mode];
  if (f) return [f(b[0], s[0]), f(b[1], s[1]), f(b[2], s[2])];
  switch (mode) {
    case 'hue':
      return setLum(setSat(s, sat(b)), lum(b));
    case 'saturation':
      return setLum(setSat(b, sat(s)), lum(b));
    case 'color':
      return setLum(s, lum(b));
    case 'luminosity':
      return setLum(b, lum(s));
    case 'darker-color':
      return lum(s) < lum(b) ? s : b;
    case 'lighter-color':
      return lum(s) > lum(b) ? s : b;
    default:
      return s;
  }
}

/**
 * Composite `top` over `base` in place: base = mix(base, blend(base, top), alpha).
 * `alpha` is per pixel (layer alpha × mask × opacity); `dissolve` uses `noise` to decide.
 */
export function compositeInto(
  base: Img,
  top: Img,
  mode: BlendMode,
  alpha: (i: number) => number,
  noise?: () => number,
): void {
  const n = base.width * base.height,
    d = base.data,
    t = top.data;
  for (let i = 0; i < n; i++) {
    let a = alpha(i);
    if (a <= 1e-5) continue;
    if (mode === 'dissolve') a = (noise?.() ?? 0.5) < a ? 1 : 0;
    const o = i * 3;
    if (mode === 'normal' || mode === 'dissolve') {
      for (let c = 0; c < 3; c++) d[o + c] = d[o + c]! + (t[o + c]! - d[o + c]!) * a;
      continue;
    }
    const bp: RGB = [
      clamp01(toPerceptual(d[o]!)),
      clamp01(toPerceptual(d[o + 1]!)),
      clamp01(toPerceptual(d[o + 2]!)),
    ];
    const sp: RGB = [
      clamp01(toPerceptual(t[o]!)),
      clamp01(toPerceptual(t[o + 1]!)),
      clamp01(toPerceptual(t[o + 2]!)),
    ];
    const r = blendPixel(mode, bp, sp);
    for (let c = 0; c < 3; c++)
      d[o + c] = d[o + c]! + (fromPerceptual(clamp01(r[c]!)) - d[o + c]!) * a;
  }
}

/** Alpha accessor for a plane scaled by a constant. */
export const planeAlpha = (p: Plane | undefined, k: number) =>
  p ? (i: number) => p[i]! * k : () => k;
