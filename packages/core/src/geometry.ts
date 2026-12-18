/** Geometry, applied after steps and layers (D6): rotate → flip → perspective → straighten → crop. */
import type { EditDocument } from '@openretouch/schema';
import { solve } from './draw.js';
import { newImg, type Img } from './image.js';
import { cropImg } from './resample.js';

type GeometryDef = NonNullable<EditDocument['geometry']>;

/** Bilinear sample of all three channels; outside the image → undefined. */
function sampleInto(src: Img, x: number, y: number, out: Float32Array, o: number): boolean {
  const w = src.width,
    h = src.height;
  const sx = x - 0.5,
    sy = y - 0.5;
  if (sx < -0.5 || sy < -0.5 || sx > w - 0.5 || sy > h - 0.5) return false;
  const cx = Math.min(w - 1.0001, Math.max(0, sx)),
    cy = Math.min(h - 1.0001, Math.max(0, sy));
  const x0 = Math.floor(cx),
    y0 = Math.floor(cy),
    fx = cx - x0,
    fy = cy - y0;
  const x1 = Math.min(w - 1, x0 + 1),
    y1 = Math.min(h - 1, y0 + 1),
    d = src.data;
  for (let c = 0; c < 3; c++)
    out[o + c] =
      d[(y0 * w + x0) * 3 + c]! * (1 - fx) * (1 - fy) +
      d[(y0 * w + x1) * 3 + c]! * fx * (1 - fy) +
      d[(y1 * w + x0) * 3 + c]! * (1 - fx) * fy +
      d[(y1 * w + x1) * 3 + c]! * fx * fy;
  return true;
}

function remap(
  src: Img,
  w: number,
  h: number,
  map: (x: number, y: number) => [number, number],
): Img {
  const out = newImg(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [u, v] = map(x + 0.5, y + 0.5);
      sampleInto(src, u, v, out.data, (y * w + x) * 3);
    }
  return out;
}

export function rotate90(img: Img, deg: 0 | 90 | 180 | 270): Img {
  if (deg === 0) return img;
  const w = img.width,
    h = img.height,
    ow = deg === 180 ? w : h,
    oh = deg === 180 ? h : w;
  const out = newImg(ow, oh);
  for (let y = 0; y < oh; y++)
    for (let x = 0; x < ow; x++) {
      const [sx, sy] =
        deg === 90 ? [y, h - 1 - x] : deg === 180 ? [w - 1 - x, h - 1 - y] : [w - 1 - y, x];
      const s = (sy * w + sx) * 3,
        o = (y * ow + x) * 3;
      out.data[o] = img.data[s]!;
      out.data[o + 1] = img.data[s + 1]!;
      out.data[o + 2] = img.data[s + 2]!;
    }
  return out;
}

export function flip(img: Img, horizontal: boolean, vertical: boolean): Img {
  if (!horizontal && !vertical) return img;
  const w = img.width,
    h = img.height,
    out = newImg(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = horizontal ? w - 1 - x : x,
        sy = vertical ? h - 1 - y : y;
      out.data.set(img.data.subarray((sy * w + sx) * 3, (sy * w + sx) * 3 + 3), (y * w + x) * 3);
    }
  return out;
}

/**
 * Keystone correction. Positive `vertical` stretches the top (fixes verticals that converge
 * upward); positive `horizontal` stretches the right side. A homography keeps lines straight.
 */
export function perspective(img: Img, vertical: number, horizontal: number, scalePct: number): Img {
  const w = img.width,
    h = img.height;
  const a = (vertical / 100) * 0.25,
    b = (horizontal / 100) * 0.25,
    s = scalePct / 100;
  // Source quad (px) that maps onto the full output rectangle.
  const quad: [number, number][] = [
    [Math.max(0, a) * w * 0.5, Math.max(0, -b) * h * 0.5],
    [w - Math.max(0, a) * w * 0.5, Math.max(0, b) * h * 0.5],
    [w - Math.max(0, -a) * w * 0.5, h - Math.max(0, b) * h * 0.5],
    [Math.max(0, -a) * w * 0.5, h - Math.max(0, -b) * h * 0.5],
  ];
  const cx = w / 2,
    cy = h / 2;
  const rect: [number, number][] = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ].map(([x, y]) => [cx + (x! - cx) * s, cy + (y! - cy) * s]);
  const A: number[][] = [],
    B: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = rect[i]!,
      [u, v] = quad[i]!;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    B.push(v);
  }
  const H = solve(A, B);
  return remap(img, w, h, (x, y) => {
    const q = H[6]! * x + H[7]! * y + 1;
    return [(H[0]! * x + H[1]! * y + H[2]!) / q, (H[3]! * x + H[4]! * y + H[5]!) / q];
  });
}

/** Rotate by `deg` (clockwise) and crop the largest same-aspect rectangle with no empty corners. */
export function straighten(img: Img, deg: number): Img {
  if (!deg) return img;
  const w = img.width,
    h = img.height,
    t = (Math.abs(deg) * Math.PI) / 180;
  const c = Math.cos(t),
    s = Math.sin(t);
  const k = Math.min(w / (w * c + h * s), h / (w * s + h * c));
  const ow = Math.max(1, Math.round(w * k)),
    oh = Math.max(1, Math.round(h * k));
  const r = (deg * Math.PI) / 180,
    cr = Math.cos(r),
    sr = Math.sin(r);
  return remap(img, ow, oh, (x, y) => {
    const dx = x - ow / 2,
      dy = y - oh / 2;
    // Inverse of a clockwise rotation (y down).
    return [w / 2 + dx * cr + dy * sr, h / 2 - dx * sr + dy * cr];
  });
}

export function crop(
  img: Img,
  box: readonly number[] | undefined,
  aspect: string | undefined,
): Img {
  const [bx0, by0, bx1, by1] = box ?? [0, 0, 1, 1];
  let x = bx0! * img.width,
    y = by0! * img.height,
    w = (bx1! - bx0!) * img.width,
    h = (by1! - by0!) * img.height;
  if (aspect) {
    const [aw, ah] = aspect.split(':').map(Number) as [number, number];
    const r = aw / ah;
    if (w / h > r) {
      const nw = h * r;
      x += (w - nw) / 2;
      w = nw;
    } else {
      const nh = w / r;
      y += (h - nh) / 2;
      h = nh;
    }
  }
  return cropImg(img, x, y, w, h);
}

export function applyGeometry(img: Img, g: GeometryDef | undefined): Img {
  if (!g) return img;
  let out = rotate90(img, g.rotate ?? 0);
  out = flip(out, g.flip?.horizontal ?? false, g.flip?.vertical ?? false);
  if (g.perspective)
    out = perspective(
      out,
      g.perspective.vertical ?? 0,
      g.perspective.horizontal ?? 0,
      g.perspective.scale ?? 100,
    );
  if (g.straighten) out = straighten(out, g.straighten);
  if (g.crop) out = crop(out, g.crop.box, g.crop.aspect);
  return out;
}
