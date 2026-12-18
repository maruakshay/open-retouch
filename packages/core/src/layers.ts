/**
 * Photoshop-style layers (D21), composited bottom → top over the edited photo.
 * Every layer renders to canvas-sized RGB + straight alpha, gets its own steps and effects,
 * then blends onto what is below with its mode, opacity, mask and clipping.
 */
import type { EditDocument } from '@openretouch/schema';
import sharp from 'sharp';
import { blendPixel, type BlendMode } from './blend.js';
import { fromPerceptual, hexToWorking, toPerceptual } from './color.js';
import {
  band,
  place,
  renderGradient,
  signedDistance,
  solid,
  transformMap,
  transparent,
  type GradientDef,
  type Rgba,
} from './draw.js';
import { clamp01, cloneImg, gaussian, newImg, rng, type Plane } from './image.js';
import { decode } from './io.js';
import { decontaminate, flattenPath, rasterize, type MaskContext } from './masks.js';
import { applySteps, type StepEnv } from './steps.js';

export type LayerDef = NonNullable<EditDocument['layers']>[number];
type Of<K extends LayerDef['type']> = Extract<LayerDef, { type: K }>;
type Effects = NonNullable<Of<'image'>['effects']>;

export interface LayerEnv {
  steps: StepEnv;
  masks: MaskContext;
  /** Absolute, root-checked path for a file referenced by the edit. */
  resolve: (file: string) => string;
  /** Long edge of the full-resolution canvas (for pixel-sized patterns). */
  fullLong: number;
  warn: (code: string, message: string, path: string) => void;
}

/** Composite `src` (RGB + alpha, already × opacity/mask) onto `dst` in place (W3C compositing). */
export function compositeRgba(dst: Rgba, src: Rgba, mode: BlendMode, seed = 1): void {
  const n = dst.alpha.length,
    d = dst.img.data,
    s = src.img.data;
  const noise = mode === 'dissolve' ? rng(seed) : undefined;
  for (let p = 0; p < n; p++) {
    let as = src.alpha[p]!;
    if (noise) as = noise() < as ? 1 : 0;
    if (as <= 1e-5) continue;
    const ab = dst.alpha[p]!,
      ao = as + ab * (1 - as),
      o = p * 3;
    let mixed: [number, number, number] = [s[o]!, s[o + 1]!, s[o + 2]!];
    if (mode !== 'normal' && mode !== 'dissolve' && ab > 0) {
      const bp: [number, number, number] = [
        clamp01(toPerceptual(d[o]!)),
        clamp01(toPerceptual(d[o + 1]!)),
        clamp01(toPerceptual(d[o + 2]!)),
      ];
      const sp: [number, number, number] = [
        clamp01(toPerceptual(s[o]!)),
        clamp01(toPerceptual(s[o + 1]!)),
        clamp01(toPerceptual(s[o + 2]!)),
      ];
      const r = blendPixel(mode, bp, sp);
      mixed = [0, 1, 2].map((c) => (1 - ab) * s[o + c]! + ab * fromPerceptual(clamp01(r[c]!))) as [
        number,
        number,
        number,
      ];
    }
    for (let c = 0; c < 3; c++) d[o + c] = (as * mixed[c]! + ab * (1 - as) * d[o + c]!) / ao;
    dst.alpha[p] = ao;
  }
}

const scaleAlpha = (a: Plane, k: number | Plane): Plane => {
  const out = new Float32Array(a.length);
  for (let p = 0; p < a.length; p++) out[p] = a[p]! * (typeof k === 'number' ? k : k[p]!);
  return out;
};

/** Composite a whole layer stack onto `canvas` (which is modified). */
export async function compositeLayers(
  canvas: Rgba,
  layers: readonly LayerDef[],
  env: LayerEnv,
  path = 'layers',
): Promise<void> {
  const w = canvas.img.width,
    h = canvas.img.height;
  let clipBase: Plane | undefined;
  for (const [i, layer] of layers.entries()) {
    const at = `${path}[${i}]`;
    if (layer.enabled === false) continue;
    const mask = layer.mask ? env.masks.get(layer.mask) : undefined;
    let alpha = new Float32Array(w * h).fill(layer.opacity ?? 1) as Plane;
    if (mask) alpha = scaleAlpha(alpha, mask.plane);
    if (layer.clip) {
      if (clipBase) alpha = scaleAlpha(alpha, clipBase);
      else
        env.warn('clip_without_base', `layer "${layer.id}" is clipped but has no layer below`, at);
    }

    if (layer.type === 'adjustment') {
      const adjusted = applySteps(cloneImg(canvas.img), layer.steps, env.steps);
      compositeRgba(canvas, { img: adjusted, alpha }, layer.blend ?? 'normal');
      if (!layer.clip) clipBase = mask?.plane ?? new Float32Array(w * h).fill(1);
      continue;
    }

    if (layer.type === 'group') {
      const blend = layer.blend ?? 'pass-through';
      if (layer.transform)
        env.warn(
          'unsupported',
          `group "${layer.id}": a transform on a group is not rendered yet`,
          `${at}.transform`,
        );
      if (blend === 'pass-through') {
        const tmp: Rgba = { img: cloneImg(canvas.img), alpha: canvas.alpha.slice() };
        await compositeLayers(tmp, layer.layers, env, `${at}.layers`);
        if (layer.steps?.length) tmp.img = applySteps(tmp.img, layer.steps, env.steps);
        compositeRgba(canvas, { img: tmp.img, alpha }, 'normal');
        if (!layer.clip) clipBase = mask?.plane ?? new Float32Array(w * h).fill(1);
      } else {
        let content = transparent(w, h);
        await compositeLayers(content, layer.layers, env, `${at}.layers`);
        if (layer.steps?.length) content.img = applySteps(content.img, layer.steps, env.steps);
        content = withEffects(content, layer.effects, layer.fill ?? 1, env, at);
        const contentAlpha = content.alpha;
        compositeRgba(canvas, { img: content.img, alpha: scaleAlpha(contentAlpha, alpha) }, blend);
        if (!layer.clip) clipBase = scaleAlpha(contentAlpha, mask?.plane ?? 1);
      }
      continue;
    }

    let content = await renderPixels(layer, w, h, env, at);
    if (mask && mask.decontaminate > 0)
      content.img = decontaminate(content.img, mask.plane, mask.decontaminate, env.masks.long).fg;
    if ('steps' in layer && layer.steps?.length)
      content.img = applySteps(content.img, layer.steps, env.steps);
    content = withEffects(content, layer.effects, layer.fill ?? 1, env, at);
    compositeRgba(
      canvas,
      { img: content.img, alpha: scaleAlpha(content.alpha, alpha) },
      layer.blend ?? 'normal',
      i + 1,
    );
    if (!layer.clip) clipBase = scaleAlpha(content.alpha, mask?.plane ?? 1);
  }
}

// --- layer content --------------------------------------------------------------------------

async function renderPixels(
  layer: Of<'image' | 'text' | 'shape' | 'fill'>,
  w: number,
  h: number,
  env: LayerEnv,
  at: string,
): Promise<Rgba> {
  switch (layer.type) {
    case 'image':
      return imageLayer(layer, w, h, env);
    case 'fill':
      return fillLayer(layer, w, h, env);
    case 'shape':
      return shapeLayer(layer, w, h, env, at);
    case 'text':
      return textLayer(layer, w, h, env, at);
  }
}

async function imageLayer(l: Of<'image'>, w: number, h: number, env: LayerEnv): Promise<Rgba> {
  const file = env.resolve(l.file);
  const meta = await sharp(file).metadata();
  const swap = (meta.orientation ?? 1) >= 5;
  const fw = (swap ? meta.height : meta.width) ?? 1,
    fh = (swap ? meta.width : meta.height) ?? 1;
  const crop = l.crop ?? [0, 0, 1, 1];
  const cropW = (crop[2] - crop[0]) * fw,
    cropH = (crop[3] - crop[1]) * fh;
  const sc = l.transform?.scale ?? 1;
  const maxScale = typeof sc === 'number' ? sc : Math.max(...sc);
  const fit = Math.min(w / cropW, h / cropH);
  // Decode just big enough for the placed size (×1.5 headroom), never larger than the file.
  const needLong = Math.ceil(Math.max(fw, fh) * fit * maxScale * 1.5);
  const dec = await decode(file, {
    alpha: true,
    ...(needLong < Math.max(fw, fh) ? { longEdge: needLong } : {}),
  });
  const k = dec.img.width / fw;
  const x0 = Math.round(crop[0] * fw * k),
    y0 = Math.round(crop[1] * fh * k);
  const cw = Math.max(1, Math.round(cropW * k)),
    ch = Math.max(1, Math.round(cropH * k));
  const src: Rgba = { img: newImg(cw, ch), alpha: new Float32Array(cw * ch) };
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) {
      const sp =
          Math.min(dec.img.height - 1, y0 + y) * dec.img.width +
          Math.min(dec.img.width - 1, x0 + x),
        dp = y * cw + x;
      for (let c = 0; c < 3; c++) src.img.data[dp * 3 + c] = dec.img.data[sp * 3 + c]!;
      src.alpha[dp] = dec.alpha ? dec.alpha[sp]! : 1;
    }
  const natural = Math.min(w / cw, h / ch); // scale 1 = fit inside the canvas
  return place(src, transformMap(l.transform, cw, ch, natural, w, h), w, h);
}

async function fillLayer(l: Of<'fill'>, w: number, h: number, env: LayerEnv): Promise<Rgba> {
  if (l.color) return solid(l.color, new Float32Array(w * h).fill(1), w, h);
  if (l.gradient) return renderGradient(l.gradient, w, h);
  const pat = l.pattern!;
  const dec = await decode(env.resolve(pat.file), { alpha: true });
  const pw = dec.img.width,
    ph = dec.img.height;
  const scale = (pat.scale ?? 1) * (Math.max(w, h) / env.fullLong);
  const rot = ((pat.angle ?? 0) * Math.PI) / 180,
    c = Math.cos(rot),
    s = Math.sin(rot);
  const out = transparent(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = (c * x + s * y) / scale,
        v = (-s * x + c * y) / scale;
      const sx = ((Math.floor(u) % pw) + pw) % pw,
        sy = ((Math.floor(v) % ph) + ph) % ph,
        sp = sy * pw + sx,
        p = y * w + x;
      for (let k = 0; k < 3; k++) out.img.data[p * 3 + k] = dec.img.data[sp * 3 + k]!;
      out.alpha[p] = dec.alpha ? dec.alpha[sp]! : 1;
    }
  return out;
}

const paint = (
  fillHex: string | undefined,
  gradient: GradientDef | undefined,
  cov: Plane,
  w: number,
  h: number,
): Rgba => {
  if (gradient) {
    const g = renderGradient(gradient, w, h);
    return { img: g.img, alpha: scaleAlpha(g.alpha, cov) };
  }
  return solid(fillHex ?? '#000000', cov, w, h);
};

function shapeCoverage(
  s: Of<'shape'>['shape'],
  w: number,
  h: number,
  long: number,
): Plane | 'line' {
  switch (s.kind) {
    case 'rectangle': {
      const [x0, y0, x1, y1] = s.box,
        r = (s.radius ?? 0) * long;
      if (r <= 0)
        return rasterize(
          [
            [x0 * w, y0 * h],
            [x1 * w, y0 * h],
            [x1 * w, y1 * h],
            [x0 * w, y1 * h],
          ],
          w,
          h,
        );
      const pts: [number, number][] = [];
      const rr = Math.min(r, ((x1 - x0) * w) / 2, ((y1 - y0) * h) / 2);
      const corners = [
        [x1 * w - rr, y0 * h + rr, -90],
        [x1 * w - rr, y1 * h - rr, 0],
        [x0 * w + rr, y1 * h - rr, 90],
        [x0 * w + rr, y0 * h + rr, 180],
      ] as const;
      for (const [cx, cy, a0] of corners)
        for (let k = 0; k <= 12; k++) {
          const a = ((a0 + (k / 12) * 90) * Math.PI) / 180;
          pts.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]);
        }
      return rasterize(pts, w, h);
    }
    case 'ellipse': {
      const [x0, y0, x1, y1] = s.box,
        cx = ((x0 + x1) / 2) * w,
        cy = ((y0 + y1) / 2) * h,
        rx = ((x1 - x0) / 2) * w,
        ry = ((y1 - y0) / 2) * h;
      const n = Math.max(32, Math.ceil(Math.max(rx, ry) * 1.5));
      return rasterize(
        Array.from(
          { length: n },
          (_, k) =>
            [
              cx + rx * Math.cos((2 * Math.PI * k) / n),
              cy + ry * Math.sin((2 * Math.PI * k) / n),
            ] as [number, number],
        ),
        w,
        h,
      );
    }
    case 'polygon': {
      const cx = s.center[0] * w,
        cy = s.center[1] * h,
        R = s.radius * long,
        rot = ((s.rotate ?? 0) - 90) * (Math.PI / 180);
      const pts: [number, number][] = [];
      const n = s.sides * (s.star ? 2 : 1);
      for (let k = 0; k < n; k++) {
        const r = s.star && k % 2 === 1 ? R * (1 - s.star / 100) : R,
          a = rot + (2 * Math.PI * k) / n;
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
      return rasterize(pts, w, h);
    }
    case 'path':
      return rasterize(flattenPath(s.nodes, false, w, h), w, h);
    case 'line':
      return 'line';
  }
}

function shapeLayer(l: Of<'shape'>, w: number, h: number, env: LayerEnv, at: string): Rgba {
  const long = Math.max(w, h);
  const cov = shapeCoverage(l.shape, w, h, long);
  const out = transparent(w, h);
  if (cov !== 'line' && (l.color || l.gradient))
    compositeRgba(out, paint(l.color, l.gradient, cov, w, h), 'normal');
  if (l.stroke) {
    const sw = Math.max(0.5, l.stroke.width * long);
    if (l.stroke.dash?.length)
      env.warn(
        'unsupported',
        `shape "${l.id}": dashed strokes are drawn solid for now`,
        `${at}.stroke.dash`,
      );
    let ring: Plane;
    if (cov === 'line') {
      const s = l.shape as Extract<Of<'shape'>['shape'], { kind: 'line' }>;
      const ax = s.from[0] * w,
        ay = s.from[1] * h,
        bx = s.to[0] * w,
        by = s.to[1] * h;
      const vx = bx - ax,
        vy = by - ay,
        vv = vx * vx + vy * vy || 1,
        round = l.stroke.cap === 'round',
        square = l.stroke.cap === 'square';
      ring = new Float32Array(w * h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const px = x + 0.5 - ax,
            py = y + 0.5 - ay;
          let t = (px * vx + py * vy) / vv;
          const ext = square ? sw / 2 / Math.sqrt(vv) : 0;
          if (!round && (t < -ext || t > 1 + ext)) continue;
          t = Math.max(0, Math.min(1, t));
          const d = Math.hypot(px - t * vx, py - t * vy);
          ring[y * w + x] = clamp01(sw / 2 - d + 0.5);
        }
    } else {
      const sd = signedDistance(cov, w, h),
        pos = l.stroke.position ?? 'center';
      ring =
        pos === 'inside'
          ? band(sd, -sw, 0)
          : pos === 'outside'
            ? band(sd, 0, sw)
            : band(sd, -sw / 2, sw / 2);
    }
    compositeRgba(out, solid(l.stroke.color ?? '#000000', ring, w, h), 'normal');
  }
  return out;
}

const escapeMarkup = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function textLayer(
  l: Of<'text'>,
  w: number,
  h: number,
  env: LayerEnv,
  at: string,
): Promise<Rgba> {
  const long = Math.max(w, h),
    sizePx = Math.max(1, l.size * long);
  if (l.vertical)
    env.warn(
      'unsupported',
      `text "${l.id}": vertical type is drawn horizontally for now`,
      `${at}.vertical`,
    );
  if (l.path)
    env.warn(
      'unsupported',
      `text "${l.id}": type on a path is drawn as point text for now`,
      `${at}.path`,
    );
  let text = l.caps === 'all-caps' ? l.text.toUpperCase() : l.text;
  text = escapeMarkup(text);
  const attrs = [
    `font_weight="${l.weight ?? 400}"`,
    l.italic ? 'font_style="italic"' : '',
    l.caps === 'small-caps' ? 'font_variant="small-caps"' : '',
    l.tracking ? `letter_spacing="${Math.round((l.tracking / 1000) * sizePx * 1024)}"` : '',
  ].filter(Boolean);
  const boxPx = l.box ? [(l.box[2] - l.box[0]) * w, (l.box[3] - l.box[1]) * h] : undefined;
  const { data, info } = await sharp({
    text: {
      text: `<span ${attrs.join(' ')}>${text}</span>`,
      font: `${l.font} ${sizePx}px`,
      ...(l.fontFile ? { fontfile: env.resolve(l.fontFile) } : {}),
      rgba: true,
      dpi: 72,
      align: l.align === 'right' ? 'right' : l.align === 'center' ? 'centre' : 'left',
      ...(l.align === 'justify' ? { justify: true } : {}),
      spacing: Math.round(((l.leading ?? 1.2) - 1) * sizePx),
      ...(boxPx ? { width: Math.max(1, Math.round(boxPx[0]!)), wrap: 'word' as const } : {}),
    },
  })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const tw = info.width,
    th = info.height,
    cov = new Float32Array(tw * th);
  for (let p = 0; p < tw * th; p++) cov[p] = data[p * 4 + 3]! / 255;
  // Fill: gradient in canvas space, else a solid color.
  const src: Rgba = { img: newImg(tw, th), alpha: cov };
  const [r, g, b] = hexToWorking(l.color ?? '#000000');
  for (let p = 0; p < tw * th; p++) {
    src.img.data[p * 3] = r;
    src.img.data[p * 3 + 1] = g;
    src.img.data[p * 3 + 2] = b;
  }
  let placed: Rgba;
  if (boxPx && l.box) {
    const ox = l.box[0] * w,
      oy = l.box[1] * h;
    placed = place(src, (x, y) => [x - ox, y - oy], w, h);
  } else {
    // Point text: anchored on transform.at — left/center/right edge by alignment, vertical center.
    const t = l.transform;
    const anchor =
      l.align === 'right' ? 1 : l.align === 'center' || l.align === 'justify' ? 0.5 : 0;
    const atPt = t?.at ?? [0.5, 0.5];
    const shift = (0.5 - anchor) * tw;
    const map = transformMap({ ...t, at: atPt }, tw, th, 1, w, h);
    placed = place(
      src,
      (x, y) => {
        const [u, v] = map(x, y);
        return [u - shift, v];
      },
      w,
      h,
    );
  }
  if (l.gradient) {
    const gr = renderGradient(l.gradient, w, h);
    placed = { img: gr.img, alpha: scaleAlpha(placed.alpha, gr.alpha) };
  }
  return placed;
}

// --- layer styles (fx) ---------------------------------------------------------------------

function withEffects(
  content: Rgba,
  fx: Effects | undefined,
  fill: number,
  env: LayerEnv,
  at: string,
): Rgba {
  const w = content.img.width,
    h = content.img.height,
    long = Math.max(w, h);
  const out = transparent(w, h);
  const A = content.alpha;
  if (!fx) {
    return { img: content.img, alpha: fill === 1 ? A : scaleAlpha(A, fill) };
  }
  for (const k of ['innerShadow', 'innerGlow', 'bevel'] as const)
    if (fx[k]) env.warn('unsupported', `effect "${k}" is not rendered yet`, `${at}.effects.${k}`);
  const spreadAlpha = (a: Plane, spread: number) =>
    spread > 0 ? a.map((v) => clamp01(v / Math.max(0.01, 1 - spread / 100))) : a;
  if (fx.dropShadow) {
    const e = fx.dropShadow,
      ang = ((e.angle ?? 120) * Math.PI) / 180,
      dist = (e.distance ?? 0.005) * long;
    const dx = -Math.cos(ang) * dist,
      dy = Math.sin(ang) * dist;
    const shifted = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const sx = Math.round(x - dx),
          sy = Math.round(y - dy);
        if (sx >= 0 && sy >= 0 && sx < w && sy < h) shifted[y * w + x] = A[sy * w + sx]!;
      }
    const blurred = spreadAlpha(
      gaussian(shifted, w, h, ((e.size ?? 0.005) * long) / 2),
      e.spread ?? 0,
    );
    compositeRgba(
      out,
      solid(e.color ?? '#000000', scaleAlpha(blurred, e.opacity ?? 0.75), w, h),
      'normal',
    );
  }
  if (fx.outerGlow) {
    const e = fx.outerGlow;
    const blurred = spreadAlpha(gaussian(A, w, h, ((e.size ?? 0.005) * long) / 2), e.spread ?? 0);
    compositeRgba(
      out,
      solid(e.color ?? '#ffffbe', scaleAlpha(blurred, e.opacity ?? 0.75), w, h),
      'normal',
    );
  }
  // Content (fill opacity applies here only), with overlays changing its color.
  let img = content.img;
  if (fx.colorOverlay || fx.gradientOverlay) {
    const base: Rgba = { img: cloneImg(img), alpha: new Float32Array(w * h).fill(1) };
    if (fx.gradientOverlay) {
      const g = renderGradient(fx.gradientOverlay.gradient, w, h);
      compositeRgba(
        base,
        { img: g.img, alpha: scaleAlpha(g.alpha, fx.gradientOverlay.opacity ?? 1) },
        fx.gradientOverlay.blend ?? 'normal',
      );
    }
    if (fx.colorOverlay) {
      const c = solid(
        fx.colorOverlay.color,
        new Float32Array(w * h).fill(fx.colorOverlay.opacity ?? 1),
        w,
        h,
      );
      compositeRgba(base, c, fx.colorOverlay.blend ?? 'normal');
    }
    img = base.img;
  }
  compositeRgba(out, { img, alpha: scaleAlpha(A, fill) }, 'normal');
  if (fx.stroke) {
    const e = fx.stroke,
      sw = Math.max(0.5, e.width * long),
      sd = signedDistance(A, w, h),
      pos = e.position ?? 'outside';
    const ring =
      pos === 'inside'
        ? band(sd, -sw, 0)
        : pos === 'center'
          ? band(sd, -sw / 2, sw / 2)
          : band(sd, 0, sw);
    const paintRing = e.gradient
      ? renderGradient(e.gradient, w, h)
      : solid(e.color ?? '#000000', new Float32Array(w * h).fill(1), w, h);
    compositeRgba(
      out,
      { img: paintRing.img, alpha: scaleAlpha(scaleAlpha(paintRing.alpha, ring), e.opacity ?? 1) },
      'normal',
    );
  }
  return out;
}
