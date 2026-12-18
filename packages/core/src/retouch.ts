/**
 * Cleanup on the source image, before any step: Clone Stamp and Healing Brush.
 * Generative ops (inpaint, generative fill) need providers (Phase 6).
 */
import type { EditDocument } from '@openretouch/schema';
import { boxBlur, cloneImg, type Img, type Plane } from './image.js';
import type { MaskContext } from './masks.js';

type RetouchDef = NonNullable<EditDocument['retouch']>[number];
type RegionDef = Extract<RetouchDef, { op: 'heal' }>['region'];

/** Region → coverage plane (a mask name or an inline box/polygon/path/brush). */
function regionPlane(region: RegionDef, masks: MaskContext): Plane {
  if (typeof region === 'string') return masks.get(region).plane;
  if (region.type === 'box') {
    const [x0, y0, x1, y1] = region.box;
    return masks.inline({
      type: 'polygon',
      points: [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
    });
  }
  return masks.inline(region);
}

function bounds(a: Plane, w: number, h: number) {
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (a[y * w + x]! > 0.01) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? undefined : { x0, y0, x1, y1 };
}

/** Copy pixels from `img` shifted by (dx, dy) px into the region, blended by its coverage. */
function stamp(
  img: Img,
  cov: Plane,
  dx: number,
  dy: number,
  opacity: number,
  correction?: Float32Array,
): Img {
  const w = img.width,
    h = img.height,
    out = cloneImg(img);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x,
        a = cov[p]! * opacity;
      if (a <= 1e-4) continue;
      const sx = Math.min(w - 1, Math.max(0, Math.round(x + dx))),
        sy = Math.min(h - 1, Math.max(0, Math.round(y + dy))),
        sp = sy * w + sx;
      for (let c = 0; c < 3; c++) {
        const src = img.data[sp * 3 + c]! + (correction ? correction[p * 3 + c]! : 0);
        out.data[p * 3 + c] = img.data[p * 3 + c]! + (src - img.data[p * 3 + c]!) * a;
      }
    }
  return out;
}

/**
 * Healing Brush: pick the source offset whose surroundings best match the region's border
 * (sum of squared differences on a ring), then add a smooth correction (a membrane solved by
 * relaxation) so the patch's colors meet the border exactly while keeping the source texture.
 */
function heal(img: Img, cov: Plane, opacity: number): Img {
  const w = img.width,
    h = img.height;
  const b = bounds(cov, w, h);
  if (!b) return img;
  const bw = b.x1 - b.x0 + 1,
    bh = b.y1 - b.y0 + 1;
  // Border ring: just outside the region.
  const grown = boxBlur(cov, w, h, 2, 1);
  const ring: number[] = [];
  for (let y = Math.max(0, b.y0 - 3); y <= Math.min(h - 1, b.y1 + 3); y++)
    for (let x = Math.max(0, b.x0 - 3); x <= Math.min(w - 1, b.x1 + 3); x++) {
      const p = y * w + x;
      if (cov[p]! < 0.05 && grown[p]! > 0.01) ring.push(p);
    }
  let best = { dx: bw * 1.5, dy: 0, score: Infinity };
  const R = Math.max(bw, bh);
  for (let k = 0; k < 48; k++) {
    const ang = (k / 16) * 2 * Math.PI,
      dist = R * (1.2 + Math.floor(k / 16) * 0.6);
    const dx = Math.round(Math.cos(ang) * dist),
      dy = Math.round(Math.sin(ang) * dist);
    if (b.x0 + dx < 0 || b.y0 + dy < 0 || b.x1 + dx >= w || b.y1 + dy >= h) continue;
    let score = 0;
    for (const p of ring) {
      const x = p % w,
        y = (p - x) / w,
        sp = (y + dy) * w + (x + dx);
      for (let c = 0; c < 3; c++) score += (img.data[p * 3 + c]! - img.data[sp * 3 + c]!) ** 2;
      if (cov[sp]! > 0.05) score += 1e3; // the source must not overlap the region
    }
    if (score < best.score) best = { dx, dy, score };
  }
  // Membrane: difference (target − source) known on the ring/outside, diffused into the region.
  const pad = 4,
    x0 = Math.max(0, b.x0 - pad),
    y0 = Math.max(0, b.y0 - pad),
    x1 = Math.min(w - 1, b.x1 + pad),
    y1 = Math.min(h - 1, b.y1 + pad);
  const rw = x1 - x0 + 1,
    rh = y1 - y0 + 1;
  const diff = new Float32Array(rw * rh * 3),
    fixed = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++)
    for (let x = 0; x < rw; x++) {
      const gx = x + x0,
        gy = y + y0,
        p = gy * w + gx,
        q = y * rw + x;
      const sx = Math.min(w - 1, Math.max(0, gx + best.dx)),
        sy = Math.min(h - 1, Math.max(0, gy + best.dy)),
        sp = sy * w + sx;
      if (cov[p]! < 0.05) {
        fixed[q] = 1;
        for (let c = 0; c < 3; c++) diff[q * 3 + c] = img.data[p * 3 + c]! - img.data[sp * 3 + c]!;
      }
    }
  for (let it = 0; it < Math.min(2000, (rw + rh) * 6); it++)
    for (let y = 1; y < rh - 1; y++)
      for (let x = 1; x < rw - 1; x++) {
        const q = y * rw + x;
        if (fixed[q]) continue;
        for (let c = 0; c < 3; c++)
          diff[q * 3 + c] =
            (diff[(q - 1) * 3 + c]! +
              diff[(q + 1) * 3 + c]! +
              diff[(q - rw) * 3 + c]! +
              diff[(q + rw) * 3 + c]!) /
            4;
      }
  const correction = new Float32Array(w * h * 3);
  for (let y = 0; y < rh; y++)
    for (let x = 0; x < rw; x++) {
      const p = (y + y0) * w + (x + x0),
        q = y * rw + x;
      for (let c = 0; c < 3; c++) correction[p * 3 + c] = diff[q * 3 + c]!;
    }
  return stamp(img, cov, best.dx, best.dy, opacity, correction);
}

export function applyRetouch(
  img: Img,
  ops: readonly RetouchDef[],
  masks: MaskContext,
  warn: (code: string, message: string, path: string) => void = () => {},
): Img {
  let cur = img;
  for (const [i, r] of ops.entries()) {
    if (r.enabled === false) continue;
    const opacity = r.opacity ?? 1;
    switch (r.op) {
      case 'clone': {
        const cov = regionPlane(r.region, masks);
        cur = stamp(cur, cov, r.offset[0] * cur.width, r.offset[1] * cur.height, opacity);
        break;
      }
      case 'heal':
        cur = heal(cur, regionPlane(r.region, masks), opacity);
        break;
      case 'inpaint':
      case 'generative-fill':
        // Needs a model provider (Phase 6). Skip it so the rest of the edit still previews.
        warn(
          'not_implemented',
          `retouch "${r.id}": "${r.op}" needs a model provider (Phase 6); skipped`,
          `retouch[${i}]`,
        );
        break;
    }
  }
  return cur;
}
