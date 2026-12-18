/**
 * Masks and selections (Photoshop: Pen, Curvature Pen, path operations, Magnetic Lasso,
 * Magic Wand, Quick Selection, Color Range, Select and Mask).
 *
 * Masks are computed on the image after retouch and before any step, so tone and color edits
 * never move a selection. All lengths are fractions of the long edge (D7), so a proxy render
 * selects the same area as the full render.
 */
import type { EditDocument } from '@openretouch/schema';
import { deltaE2000, hexToWorking, toLab, toOklab, toPerceptual } from './color.js';
import {
  boxBlur,
  clamp01,
  gaussian,
  RenderError,
  samplePlane,
  smoothstep,
  type Img,
  type Plane,
} from './image.js';
import { resizePlane } from './resample.js';

type Masks = NonNullable<EditDocument['masks']>;
export type MaskDef = Masks[string];
type PathMaskDef = Extract<MaskDef, { type: 'path' }>;
type PathNodeDef = PathMaskDef['nodes'][number];
type Refine = NonNullable<MaskDef['refine']>;
type BrushStrokeDef = Extract<MaskDef, { type: 'brush' }>['strokes'][number];
type P2 = readonly [number, number];

/** What a step or layer needs from a mask: the plane, plus Decontaminate Colors for compositing. */
export interface MaskResult {
  plane: Plane;
  decontaminate: number;
}

/** The image masks are computed from, with lazily built helper planes. */
export class MaskContext {
  readonly width: number;
  readonly height: number;
  readonly long: number;
  private perc?: [Plane, Plane, Plane];
  private grad?: Plane;
  private cache = new Map<string, MaskResult>();

  constructor(
    readonly guide: Img,
    private readonly masks: Masks,
  ) {
    this.width = guide.width;
    this.height = guide.height;
    this.long = Math.max(guide.width, guide.height);
  }

  /** Perceptually encoded R, G, B planes of the guide (what Photoshop's tools compare). */
  perceptual(): [Plane, Plane, Plane] {
    if (!this.perc) {
      const n = this.width * this.height,
        d = this.guide.data;
      const r = new Float32Array(n),
        g = new Float32Array(n),
        b = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        r[i] = clamp01(toPerceptual(d[i * 3]!));
        g[i] = clamp01(toPerceptual(d[i * 3 + 1]!));
        b[i] = clamp01(toPerceptual(d[i * 3 + 2]!));
      }
      this.perc = [r, g, b];
    }
    return this.perc;
  }

  /** Color gradient magnitude of the lightly smoothed guide (edge strength, ~0–1). */
  gradient(): Plane {
    if (!this.grad) {
      const w = this.width,
        h = this.height;
      const sm = this.perceptual().map((c) => boxBlur(c, w, h, 1, 1));
      const g = new Float32Array(w * h);
      for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
          const p = y * w + x;
          let m = 0;
          for (const c of sm) {
            const gx = c[p + 1]! - c[p - 1]!,
              gy = c[p + w]! - c[p - w]!;
            m += gx * gx + gy * gy;
          }
          g[p] = Math.sqrt(m) / 2;
        }
      this.grad = g;
    }
    return this.grad;
  }

  /** The named mask, refined, inverted and scaled by density. Cached per render. */
  get(name: string, stack: string[] = []): MaskResult {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const def = this.masks[name];
    if (!def)
      throw new RenderError(
        'unknown_mask',
        `mask "${name}" is not defined`,
        'Add it to "masks".',
        `masks.${name}`,
      );
    if (stack.includes(name))
      throw new RenderError(
        'mask_cycle',
        `mask "${name}" references itself`,
        'Remove the cycle from the combine masks.',
        `masks.${name}`,
      );
    const res = this.compute(def, [...stack, name], name);
    this.cache.set(name, res);
    return res;
  }

  /** Compute an inline mask definition (used for retouch regions). */
  inline(def: MaskDef): Plane {
    return this.compute(def, [], '(inline)').plane;
  }

  private px = (f: number) => f * this.long;

  private compute(m: MaskDef, stack: string[], name: string): MaskResult {
    const w = this.width,
      h = this.height;
    const r: Refine = m.refine ?? {};
    const aa = r.antiAlias ?? true;
    let a: Plane;
    switch (m.type) {
      case 'polygon':
        a = this.outlineMask(
          m.points.map(([x, y]) => [x * w, y * h] as P2),
          undefined,
          aa,
        );
        break;
      case 'path':
        a = this.pathMask(m, aa);
        break;
      case 'radial':
        a = this.radial(m);
        break;
      case 'linear-gradient':
        a = this.linear(m.from, m.to);
        break;
      case 'brush':
        a = this.brush(m.strokes);
        break;
      case 'luminance-range':
        a = this.luminanceRange(m.range, m.softness ?? 0.1);
        break;
      case 'color-range':
        a = this.colorRange(m.color, m.tolerance ?? 15, m.softness ?? 0.5);
        break;
      case 'magic-wand':
        a = this.magicWand(m, aa);
        break;
      case 'quick-selection':
        a = this.quickSelection(m.strokes, m.enhanceEdge ?? false);
        break;
      case 'combine': {
        const parts = m.masks.map((n) => this.get(n, stack).plane);
        a = parts[0]!.slice();
        for (const b of parts.slice(1))
          for (let i = 0; i < a.length; i++)
            a[i] =
              m.op === 'add'
                ? Math.max(a[i]!, b[i]!)
                : m.op === 'subtract'
                  ? a[i]! * (1 - b[i]!)
                  : Math.min(a[i]!, b[i]!);
        break;
      }
      case 'ai-subject':
      case 'ai-segment':
        throw new RenderError(
          'not_implemented',
          `mask "${name}": "${m.type}" needs the AI models planned for Phase 5`,
          'Until then, cut the subject with a "path" mask (with "snap") or a "quick-selection" mask.',
          `masks.${name}`,
        );
    }
    a = this.refine(a, r);
    if (r.expand) a = shiftEdge(a, w, h, this.px(r.expand));
    if (r.feather) a = boxBlur(a, w, h, this.px(r.feather) / 2, 3);
    // Invert after refine (schema: MaskInvert), so `expand` always grows the selected subject.
    if (m.invert) for (let i = 0; i < a.length; i++) a[i] = 1 - clamp01(a[i]!);
    const density = m.density ?? 1;
    for (let i = 0; i < a.length; i++) a[i] = clamp01(a[i]!) * density;
    return { plane: a, decontaminate: (r.decontaminate ?? 0) / 100 };
  }

  // --- Select and Mask -----------------------------------------------------------------------

  private refine(a: Plane, r: Refine): Plane {
    const w = this.width,
      h = this.height;
    if (r.radius) {
      const rad = Math.max(1, this.px(r.radius));
      const guide = this.perceptual();
      if (r.mode === 'object-aware') {
        // Multi-scale: each pass re-fits a narrower band, so thin strands (hair, fur) survive.
        for (const k of [1, 0.5, 0.25])
          a = guidedRefine(a, guide, w, h, Math.max(1, rad * k), 1e-4);
      } else {
        a = guidedRefine(a, guide, w, h, rad, 2e-4);
      }
      if (r.smartRadius) {
        // Hard edges get a narrow band, soft edges the full radius.
        const narrow = guidedRefine(a, guide, w, h, Math.max(1, rad / 4), 2e-4);
        const g = this.gradient();
        for (let i = 0; i < a.length; i++) {
          const hard = smoothstep(0.05, 0.25, g[i]!);
          a[i] = a[i]! * (1 - hard) + narrow[i]! * hard;
        }
      }
    }
    if (r.smooth) {
      const b = gaussian(a, w, h, Math.max(0.5, r.smooth * 0.004 * this.long));
      for (let i = 0; i < a.length; i++) a[i] = smoothstep(0.2, 0.8, b[i]!);
    }
    if (r.contrast) {
      const k = 1 / Math.max(0.05, 1 - (r.contrast / 100) * 0.95);
      for (let i = 0; i < a.length; i++) a[i] = clamp01((a[i]! - 0.5) * k + 0.5);
    }
    return a;
  }

  // --- vector selections ---------------------------------------------------------------------

  private pathMask(m: PathMaskDef, aa: boolean): Plane {
    const w = this.width,
      h = this.height;
    const snap = m.snap;
    const a = this.outlineMask(flattenPath(m.nodes, m.curvature ?? false, w, h), snap, aa);
    for (const c of m.components ?? []) {
      const b = this.outlineMask(
        flattenPath(c.nodes, c.curvature ?? m.curvature ?? false, w, h),
        snap,
        aa,
      );
      for (let i = 0; i < a.length; i++) {
        const x = a[i]!,
          y = b[i]!;
        a[i] =
          c.op === 'combine'
            ? Math.max(x, y)
            : c.op === 'subtract'
              ? x * (1 - y)
              : c.op === 'intersect'
                ? Math.min(x, y)
                : Math.abs(x - y);
      }
    }
    return a;
  }

  private outlineMask(points: P2[], snap: PathMaskDef['snap'], aa: boolean): Plane {
    const pts = snap
      ? snapOutline(
          points,
          this.gradient(),
          this.width,
          this.height,
          this.px(snap.width),
          (snap.contrast ?? 10) / 100,
        )
      : points;
    return rasterize(pts, this.width, this.height, aa);
  }

  private radial(m: Extract<MaskDef, { type: 'radial' }>): Plane {
    const w = this.width,
      h = this.height,
      a = new Float32Array(w * h);
    const cx = m.center[0] * w,
      cy = m.center[1] * h,
      rad = this.px(m.radius);
    const asp = m.aspect ?? 1,
      f = m.feather ?? 0.5;
    const rot = ((m.rotation ?? 0) * Math.PI) / 180,
      cs = Math.cos(rot),
      sn = Math.sin(rot);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const dx0 = x + 0.5 - cx,
          dy0 = y + 0.5 - cy;
        const dx = (dx0 * cs + dy0 * sn) / (rad * asp),
          dy = (-dx0 * sn + dy0 * cs) / rad;
        a[y * w + x] = 1 - smoothstep(1 - f, 1, Math.sqrt(dx * dx + dy * dy));
      }
    return a;
  }

  private linear(from: P2, to: P2): Plane {
    const w = this.width,
      h = this.height,
      a = new Float32Array(w * h);
    const fx = from[0] * w,
      fy = from[1] * h,
      vx = to[0] * w - fx,
      vy = to[1] * h - fy;
    const vv = vx * vx + vy * vy || 1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        a[y * w + x] = 1 - smoothstep(0, 1, ((x + 0.5 - fx) * vx + (y + 0.5 - fy) * vy) / vv);
    return a;
  }

  private brush(strokes: readonly BrushStrokeDef[]): Plane {
    const w = this.width,
      h = this.height,
      a = new Float32Array(w * h);
    for (const s of strokes) {
      const dab = paintStroke(s, w, h, this.long);
      for (let i = 0; i < a.length; i++)
        a[i] = s.erase ? a[i]! * (1 - dab[i]!) : Math.max(a[i]!, dab[i]!);
    }
    return a;
  }

  // --- range selections ----------------------------------------------------------------------

  private luminanceRange(range: readonly [number, number], softness: number): Plane {
    const n = this.width * this.height,
      d = this.guide.data,
      a = new Float32Array(n);
    const [lo, hi] = range,
      s = Math.max(1e-4, softness);
    for (let i = 0; i < n; i++) {
      const L = toOklab(d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!)[0];
      a[i] = L < lo ? 1 - smoothstep(0, s, lo - L) : L > hi ? 1 - smoothstep(0, s, L - hi) : 1;
    }
    return a;
  }

  private colorRange(hex: string, tolerance: number, softness: number): Plane {
    const target = toLab(...hexToWorking(hex));
    const d = this.guide.data,
      a = new Float32Array(this.width * this.height);
    const width = Math.max(1, softness * Math.max(tolerance, 10));
    for (let i = 0; i < a.length; i++) {
      const dE = deltaE2000(target, toLab(d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!));
      a[i] = dE <= tolerance ? 1 : 1 - smoothstep(0, width, dE - tolerance);
    }
    return a;
  }

  // --- Magic Wand ----------------------------------------------------------------------------

  private magicWand(m: Extract<MaskDef, { type: 'magic-wand' }>, aa: boolean): Plane {
    const w = this.width,
      h = this.height,
      n = w * h;
    const [R, G, B] = this.perceptual();
    const tol = (m.tolerance ?? 32) / 255;
    const contiguous = m.contiguous ?? true;
    const half =
      m.sampleSize && m.sampleSize !== 'point' ? (parseInt(m.sampleSize, 10) - 1) / 2 : 0;
    let sel: Plane = new Float32Array(n);
    m.points.forEach((click, ci) => {
      const cx = Math.round(click.at[0] * (w - 1)),
        cy = Math.round(click.at[1] * (h - 1));
      let r = 0,
        g = 0,
        b = 0,
        c = 0;
      for (let dy = -half; dy <= half; dy++)
        for (let dx = -half; dx <= half; dx++) {
          const x = Math.min(w - 1, Math.max(0, cx + dx)),
            y = Math.min(h - 1, Math.max(0, cy + dy)),
            p = y * w + x;
          r += R[p]!;
          g += G[p]!;
          b += B[p]!;
          c++;
        }
      r /= c;
      g /= c;
      b /= c;
      const within = (p: number) =>
        Math.abs(R[p]! - r) <= tol && Math.abs(G[p]! - g) <= tol && Math.abs(B[p]! - b) <= tol;
      const hit = new Uint8Array(n);
      if (contiguous) {
        const start = cy * w + cx;
        const stack = new Int32Array(n);
        let top = 0;
        if (within(start)) {
          hit[start] = 1;
          stack[top++] = start;
        }
        while (top > 0) {
          const p = stack[--top]!,
            x = p % w;
          if (x > 0 && !hit[p - 1] && within(p - 1)) {
            hit[p - 1] = 1;
            stack[top++] = p - 1;
          }
          if (x < w - 1 && !hit[p + 1] && within(p + 1)) {
            hit[p + 1] = 1;
            stack[top++] = p + 1;
          }
          if (p >= w && !hit[p - w] && within(p - w)) {
            hit[p - w] = 1;
            stack[top++] = p - w;
          }
          if (p < n - w && !hit[p + w] && within(p + w)) {
            hit[p + w] = 1;
            stack[top++] = p + w;
          }
        }
      } else for (let p = 0; p < n; p++) hit[p] = within(p) ? 1 : 0;
      const mode = ci === 0 ? 'new' : (click.mode ?? 'add');
      for (let p = 0; p < n; p++) {
        const v = hit[p]!;
        sel[p] =
          mode === 'new'
            ? v
            : mode === 'add'
              ? Math.max(sel[p]!, v)
              : mode === 'subtract'
                ? sel[p]! * (1 - v)
                : Math.min(sel[p]!, v);
      }
    });
    if (aa) sel = antiAliasBinary(sel, w, h);
    return sel;
  }

  // --- Quick Selection -----------------------------------------------------------------------

  /**
   * Strokes seed the selection; it grows to the nearest image edges. Implemented as a two-label
   * geodesic segmentation (foreground = painted strokes, background = image border and erase
   * strokes; path cost = edge strength), at most 1024 px on the long edge, then upsampled and
   * re-fitted to the full-resolution edges.
   */
  private quickSelection(strokes: readonly BrushStrokeDef[], enhanceEdge: boolean): Plane {
    const W = this.width,
      H = this.height;
    const scale = Math.min(1, 1024 / this.long);
    const w = Math.max(1, Math.round(W * scale)),
      h = Math.max(1, Math.round(H * scale));
    const n = w * h;
    const grad = scale === 1 ? this.gradient() : resizePlane(this.gradient(), W, H, w, h);
    const fg = new Float32Array(n),
      bg = new Float32Array(n);
    for (const s of strokes) {
      const dab = paintStroke({ ...s, hardness: 1 }, w, h, Math.max(w, h));
      for (let i = 0; i < n; i++) if (dab[i]! > 0.5) (s.erase ? bg : fg)[i] = 1;
    }
    for (let x = 0; x < w; x++) bg[x] = bg[(h - 1) * w + x] = 1;
    for (let y = 0; y < h; y++) bg[y * w] = bg[y * w + w - 1] = 1;
    for (let i = 0; i < n; i++) if (fg[i]) bg[i] = 0;
    // Edge cost: strong edges are expensive to cross; flat areas cost little.
    const cost = new Float32Array(n);
    for (let i = 0; i < n; i++) cost[i] = 0.002 + 40 * grad[i]! * grad[i]!;
    const dF = geodesic(fg, cost, w, h),
      dB = geodesic(bg, cost, w, h);
    let a: Plane = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = dF[i]! < dB[i]! ? 1 : 0;
    if (scale !== 1) a = resizePlane(a, w, h, W, H);
    for (let i = 0; i < a.length; i++) a[i] = clamp01(a[i]!);
    a = guidedRefine(
      a,
      this.perceptual(),
      W,
      H,
      Math.max(1, (enhanceEdge ? 3 : 1.5) / scale),
      1e-4,
    );
    if (enhanceEdge) {
      const b = gaussian(a, W, H, 1);
      for (let i = 0; i < a.length; i++) a[i] = smoothstep(0.15, 0.85, b[i]!);
    }
    return a;
  }
}

// --- geometry helpers ------------------------------------------------------------------------

/**
 * Pen tool: resolve smooth points and Curvature Pen handles. A smooth point's missing handle
 * mirrors the other; an `in` handle off the line of `out` is turned onto it (its length kept).
 */
export function resolveHandles(
  nodes: readonly PathNodeDef[],
  curvature: boolean,
  w: number,
  h: number,
) {
  const n = nodes.length;
  return nodes.map((k, i) => {
    let inn: P2 | undefined = k.in,
      out: P2 | undefined = k.out;
    if (curvature && !k.corner && !inn && !out) {
      const a = nodes[(i - 1 + n) % n]!.at,
        b = nodes[(i + 1) % n]!.at;
      const t = [(b[0] - a[0]) / 6, (b[1] - a[1]) / 6] as const;
      inn = [k.at[0] - t[0], k.at[1] - t[1]];
      out = [k.at[0] + t[0], k.at[1] + t[1]];
    }
    if (k.smooth) {
      if (out && !inn) inn = [2 * k.at[0] - out[0], 2 * k.at[1] - out[1]];
      else if (inn && !out) out = [2 * k.at[0] - inn[0], 2 * k.at[1] - inn[1]];
      else if (inn && out) {
        const dx = out[0] - k.at[0],
          dy = out[1] - k.at[1];
        const lo = Math.hypot(dx * w, dy * h) || 1;
        const li = Math.hypot((inn[0] - k.at[0]) * w, (inn[1] - k.at[1]) * h);
        inn = [k.at[0] - (dx * li) / lo, k.at[1] - (dy * li) / lo];
      }
    }
    return { at: k.at, in: inn, out };
  });
}

/** Flatten a closed Bézier path into pixel-space points (~1.5 px apart). */
export function flattenPath(
  nodes: readonly PathNodeDef[],
  curvature: boolean,
  w: number,
  h: number,
): P2[] {
  const res = resolveHandles(nodes, curvature, w, h);
  const pts: P2[] = [];
  for (let k = 0; k < res.length; k++) {
    const a = res[k]!,
      b = res[(k + 1) % res.length]!;
    const p0 = a.at,
      p1 = a.out ?? a.at,
      p2 = b.in ?? b.at,
      p3 = b.at;
    const len =
      Math.hypot((p3[0] - p0[0]) * w, (p3[1] - p0[1]) * h) +
      Math.hypot((p1[0] - p0[0]) * w, (p1[1] - p0[1]) * h) +
      Math.hypot((p3[0] - p2[0]) * w, (p3[1] - p2[1]) * h);
    const steps = Math.max(1, Math.ceil(len / 1.5));
    for (let t = 0; t < steps; t++) {
      const u = t / steps,
        v = 1 - u;
      const x =
        v * v * v * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * p3[0];
      const y =
        v * v * v * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * p3[1];
      pts.push([x * w, y * h]);
    }
  }
  return pts;
}

/**
 * Magnetic Lasso: move each outline point along its normal to the nearest strong edge within
 * `width` px. Edges weaker than `contrast` leave the drawn outline where it is.
 */
export function snapOutline(
  pts: P2[],
  grad: Plane,
  w: number,
  h: number,
  width: number,
  contrast: number,
): P2[] {
  const n = pts.length,
    thr = contrast * 0.25,
    wd = Math.max(1, width);
  const off = new Float32Array(n),
    normals: P2[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[(i - 2 + n) % n]!,
      b = pts[(i + 2) % n]!;
    let nx = -(b[1] - a[1]),
      ny = b[0] - a[0];
    const l = Math.hypot(nx, ny) || 1;
    nx /= l;
    ny /= l;
    normals.push([nx, ny]);
    const prof: [number, number][] = [];
    for (let t = -wd; t <= wd; t += 0.5)
      prof.push([t, samplePlane(grad, w, h, pts[i]![0] + t * nx, pts[i]![1] + t * ny)]);
    let best = 0,
      bestT = 0;
    for (let k = 1; k + 1 < prof.length; k++) {
      const [t, v] = prof[k]!;
      if (v < thr || v < prof[k - 1]![1] || v < prof[k + 1]![1]) continue;
      const score = v * (1 - (0.8 * Math.abs(t)) / wd);
      if (score > best) {
        best = score;
        bestT = t;
      }
    }
    off[i] = bestT;
  }
  // Median then mean along the contour, so one noisy point cannot make a spike.
  const k = 4,
    med = new Float32Array(n),
    win: number[] = [];
  for (let i = 0; i < n; i++) {
    win.length = 0;
    for (let j = -k; j <= k; j++) win.push(off[(i + j + n) % n]!);
    win.sort((x, y) => x - y);
    med[i] = win[k]!;
  }
  return pts.map((p, i) => {
    let acc = 0;
    for (let j = -2; j <= 2; j++) acc += med[(i + j + n) % n]!;
    const t = acc / 5,
      [nx, ny] = normals[i]!;
    return [p[0] + t * nx, p[1] + t * ny] as P2;
  });
}

/** Scanline polygon fill with exact horizontal coverage and 4× vertical supersampling. */
export function rasterize(pts: readonly P2[], w: number, h: number, aa = true): Plane {
  const a = new Float32Array(w * h),
    sub = aa ? 4 : 1,
    xs: number[] = [];
  for (let y = 0; y < h; y++)
    for (let s = 0; s < sub; s++) {
      const yy = y + (s + 0.5) / sub;
      xs.length = 0;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i]!,
          [xj, yj] = pts[j]!;
        if (yi > yy !== yj > yy) xs.push(xi + ((yy - yi) / (yj - yi)) * (xj - xi));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        let x0 = Math.max(0, xs[k]!),
          x1 = Math.min(w, xs[k + 1]!);
        if (!aa) {
          x0 = Math.round(x0);
          x1 = Math.round(x1);
        }
        if (x1 <= x0) continue;
        const i0 = Math.floor(x0),
          i1 = Math.floor(x1),
          row = y * w;
        if (i0 === i1) {
          a[row + i0]! += (x1 - x0) / sub;
          continue;
        }
        a[row + i0]! += (i0 + 1 - x0) / sub;
        for (let x = i0 + 1; x < i1; x++) a[row + x]! += 1 / sub;
        if (i1 < w) a[row + i1]! += (x1 - i1) / sub;
      }
    }
  for (let i = 0; i < a.length; i++) a[i] = Math.min(1, a[i]!);
  return a;
}

/** Brush stroke: dabs along the polyline; `hardness` 1 = hard edge, 0 = soft. */
export function paintStroke(s: BrushStrokeDef, w: number, h: number, long: number): Plane {
  const a = new Float32Array(w * h);
  const R = Math.max(0.5, (s.size * long) / 2),
    hard = s.hardness ?? 0.5;
  const pts = s.points.map(([x, y]) => [x * w, y * h] as P2);
  const dab = (cx: number, cy: number) => {
    const x0 = Math.max(0, Math.floor(cx - R)),
      x1 = Math.min(w - 1, Math.ceil(cx + R));
    const y0 = Math.max(0, Math.floor(cy - R)),
      y1 = Math.min(h - 1, Math.ceil(cy + R));
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        const v = hard >= 1 ? clamp01(R + 0.5 - d) : 1 - smoothstep(hard * R, R, d);
        if (v > a[y * w + x]!) a[y * w + x] = v;
      }
  };
  if (pts.length === 1) dab(pts[0]![0], pts[0]![1]);
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i]!,
      [bx, by] = pts[i + 1]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(0.5, R / 4)));
    for (let t = 0; t <= steps; t++)
      dab(ax + ((bx - ax) * t) / steps, ay + ((by - ay) * t) / steps);
  }
  return a;
}

/** Grow (+px) or shrink (−px) a mask edge (Select and Mask › Shift Edge). */
export function shiftEdge(a: Plane, w: number, h: number, px: number): Plane {
  if (Math.abs(px) < 0.25) return a;
  const b = boxBlur(a, w, h, Math.abs(px), 1);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++)
    out[i] = px > 0 ? Math.min(1, b[i]! * 2) : Math.max(0, b[i]! * 2 - 1);
  return out;
}

/** Soften a 0/1 selection's stair-steps: only pixels on the boundary get partial values. */
function antiAliasBinary(a: Plane, w: number, h: number): Plane {
  const b = boxBlur(a, w, h, 1, 1),
    out = a.slice();
  for (let i = 0; i < a.length; i++)
    if (b[i]! > 0 && b[i]! < 1) out[i] = smoothstep(0.15, 0.85, b[i]!);
  return out;
}

/**
 * Edge detection (Select and Mask › Radius): a color guided filter (He et al.) re-fits the mask
 * to the guide image, only inside the band within `r` px of the edge; solid areas stay as drawn.
 */
export function guidedRefine(
  p: Plane,
  I: [Plane, Plane, Plane],
  w: number,
  h: number,
  r: number,
  eps: number,
): Plane {
  const n = w * h;
  const box = (x: Plane) => boxBlur(x, w, h, r, 1);
  const mI = I.map(box);
  const mp = box(p);
  const prod = (x: Plane, y: Plane) => {
    const t = new Float32Array(n);
    for (let i = 0; i < n; i++) t[i] = x[i]! * y[i]!;
    return box(t);
  };
  const cov = I.map((c, k) => {
    const m = prod(c, p);
    for (let i = 0; i < n; i++) m[i] = m[i]! - mI[k]![i]! * mp[i]!;
    return m;
  });
  const v: Record<string, Plane> = {};
  for (const [k, l] of [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 1],
    [1, 2],
    [2, 2],
  ] as const) {
    const m = prod(I[k], I[l]);
    for (let i = 0; i < n; i++) m[i] = m[i]! - mI[k]![i]! * mI[l]![i]!;
    v[`${k}${l}`] = m;
  }
  const A0 = new Float32Array(n),
    A1 = new Float32Array(n),
    A2 = new Float32Array(n),
    B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = v['00']![i]! + eps,
      b = v['01']![i]!,
      c = v['02']![i]!,
      d = v['11']![i]! + eps,
      e = v['12']![i]!,
      f = v['22']![i]! + eps;
    const i00 = d * f - e * e,
      i01 = c * e - b * f,
      i02 = b * e - c * d,
      i11 = a * f - c * c,
      i12 = b * c - a * e,
      i22 = a * d - b * b;
    const det = a * i00 + b * i01 + c * i02 || 1e-12;
    const c0 = cov[0]![i]!,
      c1 = cov[1]![i]!,
      c2 = cov[2]![i]!;
    const a0 = (i00 * c0 + i01 * c1 + i02 * c2) / det,
      a1 = (i01 * c0 + i11 * c1 + i12 * c2) / det,
      a2 = (i02 * c0 + i12 * c1 + i22 * c2) / det;
    A0[i] = a0;
    A1[i] = a1;
    A2[i] = a2;
    B[i] = mp[i]! - a0 * mI[0]![i]! - a1 * mI[1]![i]! - a2 * mI[2]![i]!;
  }
  const mA0 = box(A0),
    mA1 = box(A1),
    mA2 = box(A2),
    mB = box(B);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const inBand = mp[i]! > 0.01 && mp[i]! < 0.99;
    q[i] = inBand
      ? clamp01(mA0[i]! * I[0][i]! + mA1[i]! * I[1][i]! + mA2[i]! * I[2][i]! + mB[i]!)
      : p[i]!;
  }
  return q;
}

/** Geodesic distance from seed pixels over a per-pixel cost (Dijkstra, 8-connected). */
function geodesic(seeds: Plane, cost: Plane, w: number, h: number): Float32Array {
  const n = w * h,
    dist = new Float32Array(n).fill(Infinity);
  const heap = new MinHeap(n);
  for (let i = 0; i < n; i++)
    if (seeds[i]) {
      dist[i] = 0;
      heap.push(i, 0);
    }
  const D = Math.SQRT2;
  const nb = [
    [-1, 0, 1],
    [1, 0, 1],
    [0, -1, 1],
    [0, 1, 1],
    [-1, -1, D],
    [1, -1, D],
    [-1, 1, D],
    [1, 1, D],
  ] as const;
  while (heap.size > 0) {
    const [p, d] = heap.pop();
    if (d > dist[p]!) continue;
    const x = p % w,
      y = (p - x) / w;
    for (const [dx, dy, len] of nb) {
      const xx = x + dx,
        yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const q = yy * w + xx;
      const nd = d + len * (cost[p]! + cost[q]!) * 0.5;
      if (nd < dist[q]!) {
        dist[q] = nd;
        heap.push(q, nd);
      }
    }
  }
  return dist;
}

class MinHeap {
  private ids: Int32Array;
  private keys: Float32Array;
  size = 0;
  constructor(cap: number) {
    this.ids = new Int32Array(cap * 2 + 16);
    this.keys = new Float32Array(cap * 2 + 16);
  }
  push(id: number, key: number) {
    if (this.size >= this.ids.length) {
      const ids = new Int32Array(this.ids.length * 2),
        keys = new Float32Array(this.keys.length * 2);
      ids.set(this.ids);
      keys.set(this.keys);
      this.ids = ids;
      this.keys = keys;
    }
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent]! <= key) break;
      this.ids[i] = this.ids[parent]!;
      this.keys[i] = this.keys[parent]!;
      i = parent;
    }
    this.ids[i] = id;
    this.keys[i] = key;
  }
  pop(): [number, number] {
    const id = this.ids[0]!,
      key = this.keys[0]!;
    const lastId = this.ids[--this.size]!,
      lastKey = this.keys[this.size]!;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.size) break;
      if (c + 1 < this.size && this.keys[c + 1]! < this.keys[c]!) c++;
      if (this.keys[c]! >= lastKey) break;
      this.ids[i] = this.ids[c]!;
      this.keys[i] = this.keys[c]!;
      i = c;
    }
    this.ids[i] = lastId;
    this.keys[i] = lastKey;
    return [id, key];
  }
}

/**
 * Decontaminate Colors: estimate the pure subject color (F) and pure background color (B) for
 * edge pixels from the nearby solid areas. Returns two images that equal `img` everywhere except
 * in the edge band, where they hold the estimates (mixed with the original by `amount`).
 */
export function decontaminate(
  img: Img,
  mask: Plane,
  amount: number,
  long: number,
): { fg: Img; bg: Img } {
  const w = img.width,
    h = img.height,
    n = w * h;
  const r = Math.max(2, 0.006 * long);
  const fgW = new Float32Array(n),
    bgW = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    fgW[i] = mask[i]! > 0.97 ? 1 : 0;
    bgW[i] = mask[i]! < 0.03 ? 1 : 0;
  }
  const est = (wt: Plane) => {
    const sw = boxBlur(wt, w, h, r, 2);
    const ch = [0, 1, 2].map((c) => {
      const t = new Float32Array(n);
      for (let i = 0; i < n; i++) t[i] = img.data[i * 3 + c]! * wt[i]!;
      return boxBlur(t, w, h, r, 2);
    });
    return { sw, ch };
  };
  const F = est(fgW),
    B = est(bgW);
  const fg: Img = { width: w, height: h, data: img.data.slice() };
  const bg: Img = { width: w, height: h, data: img.data.slice() };
  for (let i = 0; i < n; i++) {
    const m = mask[i]!;
    if (m <= 0.001 || m >= 0.999) continue;
    for (let c = 0; c < 3; c++) {
      const o = img.data[i * 3 + c]!;
      if (F.sw[i]! > 1e-3) fg.data[i * 3 + c] = o + (F.ch[c]![i]! / F.sw[i]! - o) * amount;
      if (B.sw[i]! > 1e-3) bg.data[i * 3 + c] = o + (B.ch[c]![i]! / B.sw[i]! - o) * amount;
    }
  }
  return { fg, bg };
}
