/**
 * The pipeline: source → retouch → steps → layers (bottom→top) → geometry → export.
 * Everything between decode and encode is Float32 linear Rec.2020 (D2).
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { EXPORT_PRESETS, fileReferences, type EditDocument } from '@openretouch/schema';
import { SPACES } from './color.js';
import { applyGeometry } from './geometry.js';
import { RenderError, type Img, type Plane } from './image.js';
import { decode, encode, encodePsd, readExifText, type PsdLayerInput } from './io.js';
import { compositeLayers } from './layers.js';
import { parseCube, type Lut } from './lut.js';
import { MaskContext } from './masks.js';
import { runOp } from './ops.js';
import { resize, cropImg } from './resample.js';
import { applyRetouch } from './retouch.js';
import { applySteps } from './steps.js';

export interface RenderWarning {
  code: string;
  message: string;
  path: string;
}

export interface RenderOptions {
  /** Directory the edit file lives in: every relative path in the document resolves against it. */
  baseDir: string;
  /** Absolute path of the source image. */
  sourcePath: string;
  /** Project root: referenced files must stay inside it unless `allowOutsideRoot`. */
  root: string;
  allowOutsideRoot?: boolean;
  /** Render a proxy with this long edge (px). Omit for full resolution. */
  proxyLongEdge?: number;
  /** Keep each step's result for a layered PSD. */
  collectStepLayers?: boolean;
}

export interface StepLayer {
  name: string;
  /** The step's full-strength result over the whole image (after geometry). */
  img: Img;
  /** The step's mask × opacity (after geometry), or undefined for an unmasked step. */
  mask?: Plane;
  opacity: number;
}

export interface RenderResult {
  image: Img;
  sourceWidth: number;
  sourceHeight: number;
  proxy: boolean;
  warnings: RenderWarning[];
  timings: Record<string, number>;
  /** Image after retouch (after geometry), the bottom PSD layer. */
  base?: Img;
  stepLayers?: StepLayer[];
}

const isInside = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function resolver(o: Pick<RenderOptions, 'baseDir' | 'root' | 'allowOutsideRoot'>) {
  return (file: string) => {
    const abs = path.resolve(o.baseDir, file);
    if (!o.allowOutsideRoot && !isInside(path.resolve(o.root), abs))
      throw new RenderError(
        'path_outside_root',
        `"${file}" resolves outside the project root`,
        'Keep referenced files inside the project, or pass --allow-outside-root for trusted files.',
      );
    return abs;
  };
}

/** Pack a plane into an Img (red channel) so geometry can move it with the image. */
const planeImg = (p: Plane, w: number, h: number): Img => {
  const d = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) d[i * 3] = p[i]!;
  return { width: w, height: h, data: d };
};
const imgPlane = (img: Img): Plane => {
  const out = new Float32Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) out[i] = img.data[i * 3]!;
  return out;
};

export async function renderDocument(doc: EditDocument, o: RenderOptions): Promise<RenderResult> {
  if (doc.kind === 'look')
    throw new RenderError(
      'cannot_render_look',
      'a look file has no source image',
      'Render an edit file that "extends" this look.',
    );
  const t0 = performance.now(),
    timings: Record<string, number> = {};
  const lap = (k: string, t: number) => (timings[k] = Math.round(performance.now() - t));
  const warnings: RenderWarning[] = [];
  const warn = (code: string, message: string, p: string) =>
    warnings.push({ code, message, path: p });
  const resolve = resolver(o);

  // LUTs, loaded once.
  const luts = new Map<string, Lut>();
  for (const ref of fileReferences(doc)) {
    if (!/\.cube$/i.test(ref.file) || luts.has(ref.file)) continue;
    const abs = resolve(ref.file);
    luts.set(ref.file, parseCube(await readFile(abs, 'utf8'), ref.file));
  }

  let t = performance.now();
  const dec = await decode(
    resolve(o.sourcePath),
    o.proxyLongEdge ? { longEdge: o.proxyLongEdge } : {},
  );
  lap('decode', t);
  const fullLong = Math.max(dec.fullWidth, dec.fullHeight);
  const masksDef = doc.masks ?? {};

  t = performance.now();
  let img = dec.img;
  if (doc.retouch?.length)
    img = applyRetouch(img, doc.retouch, new MaskContext(img, masksDef), warn);
  lap('retouch', t);

  // Masks see the retouched image before any step, so tone edits never move a selection.
  const masks = new MaskContext(img, masksDef);
  const long = Math.max(img.width, img.height);
  const opCtx = { long, fullLong, luts };
  const collected: { name: string; img: Img; mask?: Plane; opacity: number }[] = [];
  const stepEnv = {
    masks,
    ops: opCtx,
    ...(o.collectStepLayers
      ? {
          onStep: (
            step: { id: string; opacity?: number },
            _after: Img,
            full: Img,
            mask: Plane | undefined,
          ) =>
            collected.push({
              name: step.id,
              img: full,
              ...(mask ? { mask } : {}),
              opacity: step.opacity ?? 1,
            }),
        }
      : {}),
  };
  const base = o.collectStepLayers ? img : undefined;

  t = performance.now();
  img = applySteps(img, doc.steps, stepEnv);
  lap('steps', t);

  if (doc.layers?.length) {
    t = performance.now();
    const canvas = { img, alpha: new Float32Array(img.width * img.height).fill(1) };
    await compositeLayers(canvas, doc.layers, {
      steps: { masks, ops: opCtx },
      masks,
      resolve,
      fullLong,
      warn,
    });
    img = canvas.img;
    lap('layers', t);
    if (o.collectStepLayers) collected.push({ name: 'layers', img, opacity: 1 });
  }

  t = performance.now();
  const geo = (x: Img) => applyGeometry(x, doc.geometry);
  const image = geo(img);
  lap('geometry', t);
  timings.total = Math.round(performance.now() - t0);

  return {
    image,
    sourceWidth: dec.fullWidth,
    sourceHeight: dec.fullHeight,
    proxy: dec.img.width < dec.fullWidth || dec.img.height < dec.fullHeight,
    warnings,
    timings,
    ...(base ? { base: geo(base) } : {}),
    ...(o.collectStepLayers
      ? {
          stepLayers: collected.map((c) => ({
            name: c.name,
            img: geo(c.img),
            ...(c.mask ? { mask: imgPlane(geo(planeImg(c.mask, img.width, img.height))) } : {}),
            opacity: c.opacity,
          })),
        }
      : {}),
  };
}

// --- export -------------------------------------------------------------------------------------

type ExportDef = NonNullable<EditDocument['exports']>[number];

export interface ExportedFile {
  file: string;
  format: ExportDef['format'];
  width: number;
  height: number;
  bytes: number;
}

const SHARPEN = { screen: [0.5, 0.5], matte: [1, 1], glossy: [0.8, 0.7] } as const;
const SHARPEN_AMOUNT = { low: 0.5, standard: 1, high: 1.5 } as const;

/** Size an image for one export: preset, then explicit resize (which wins). */
export function sizeForExport(img: Img, e: ExportDef): Img {
  const preset = e.preset ? EXPORT_PRESETS[e.preset] : undefined;
  const spec: { longEdge?: number; width?: number; height?: number; fit?: string } = {
    ...(preset ?? {}),
    ...(e.resize ?? {}),
  };
  const w = img.width,
    h = img.height;
  if (spec.fit === 'none' && !e.resize) return img;
  if (spec.width && spec.height && spec.fit === 'cover') {
    const s = Math.max(spec.width / w, spec.height / h);
    const rw = Math.max(spec.width, Math.round(w * s)),
      rh = Math.max(spec.height, Math.round(h * s));
    const r = resize(img, rw, rh);
    return cropImg(r, (rw - spec.width) / 2, (rh - spec.height) / 2, spec.width, spec.height);
  }
  let s = 1;
  if (spec.longEdge) s = Math.min(1, spec.longEdge / Math.max(w, h));
  else if (spec.width && spec.height) s = Math.min(spec.width / w, spec.height / h);
  else if (spec.width) s = spec.width / w;
  else if (spec.height) s = spec.height / h;
  if (s === 1) return img;
  return resize(img, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
}

function outputSharpen(img: Img, e: ExportDef): Img {
  if (!e.sharpen) return img;
  const medium = typeof e.sharpen === 'string' ? e.sharpen : e.sharpen.medium;
  const level = typeof e.sharpen === 'string' ? 'standard' : (e.sharpen.amount ?? 'standard');
  const [radius, amount] = SHARPEN[medium];
  const long = Math.max(img.width, img.height);
  return runOp(
    img,
    { id: 'output-sharpen', op: 'sharpen', amount: amount * SHARPEN_AMOUNT[level] * 100, radius },
    { long, fullLong: long, luts: new Map() },
  );
}

function fileName(template: string | undefined, e: ExportDef, name: string): string {
  const ext = e.format === 'tiff' ? 'tif' : e.format;
  const t = template ?? (e.preset ? '{name}-{preset}.{ext}' : '{name}.{ext}');
  return t
    .replaceAll('{name}', name)
    .replaceAll('{preset}', e.preset ?? 'full')
    .replaceAll('{format}', e.format)
    .replaceAll('{ext}', ext);
}

export interface ExportOptions {
  outDir: string;
  /** Base for {name}: the edit file name without .json. */
  name: string;
  sourcePath: string;
  exports?: ExportDef[];
}

export async function exportRendered(
  doc: EditDocument,
  r: RenderResult,
  o: ExportOptions,
): Promise<{ files: ExportedFile[]; warnings: RenderWarning[] }> {
  const list = o.exports ?? doc.exports ?? [{ format: 'jpg' as const }];
  const warnings: RenderWarning[] = [];
  const files: ExportedFile[] = [];
  const used = new Set<string>();
  await mkdir(o.outDir, { recursive: true });
  let exifCache: Record<string, string> | undefined;
  for (const [i, e] of list.entries()) {
    let name = fileName(e.filename, e, o.name);
    for (let k = 2; used.has(name); k++) name = fileName(e.filename, e, `${o.name}-${k}`);
    used.add(name);
    const file = path.resolve(o.outDir, name);
    if (path.resolve(o.sourcePath) === file)
      throw new RenderError(
        'would_overwrite_source',
        `export ${i} would overwrite the source image`,
        'Change "filename" or --out; originals are never modified.',
        `exports[${i}].filename`,
      );
    const space = SPACES[e.colorSpace ?? 'srgb'];
    const bitDepth = e.bitDepth ?? 8;
    let bytes: Buffer;
    let img = outputSharpen(sizeForExport(r.image, e), e);
    if (e.format === 'psd') {
      let layers: PsdLayerInput[] = [];
      if (e.layered) {
        if (!r.stepLayers || !r.base) {
          warnings.push({
            code: 'psd_not_layered',
            message: 'layered PSD needs a render with step layers; wrote a flat PSD',
            path: `exports[${i}].layered`,
          });
        } else {
          const fit = (x: Img) => sizeForExport(x, e);
          const fitPlane = (p: Plane, w: number, h: number) => {
            const d = new Float32Array(w * h * 3);
            for (let k = 0; k < w * h; k++) d[k * 3] = p[k]!;
            const s = fit({ width: w, height: h, data: d }),
              out = new Float32Array(s.width * s.height);
            for (let k = 0; k < out.length; k++) out[k] = s.data[k * 3]!;
            return out;
          };
          layers = [
            { name: 'source (retouched)', img: fit(r.base) },
            ...r.stepLayers.map((s) => ({
              name: s.name,
              img: fit(s.img),
              ...(s.mask ? { mask: fitPlane(s.mask, s.img.width, s.img.height) } : {}),
              ...(s.opacity !== 1 ? { opacity: s.opacity } : {}),
            })),
          ];
          img = sizeForExport(r.image, e);
        }
      }
      bytes = encodePsd(img, layers, space, bitDepth);
    } else {
      const meta = e.metadata ?? 'copyright';
      let exif: Record<string, string> | undefined;
      if (meta !== 'none') {
        exifCache ??= await readExifText(o.sourcePath).catch(() => ({}));
        const keep =
          meta === 'all'
            ? exifCache
            : Object.fromEntries(
                Object.entries(exifCache).filter(([k]) => k === 'Artist' || k === 'Copyright'),
              );
        if (Object.keys(keep).length) exif = keep;
        if (meta === 'all')
          warnings.push({
            code: 'metadata_partial',
            message:
              '"all" keeps the main EXIF text tags (camera, date, artist, copyright); GPS and maker notes are not copied yet',
            path: `exports[${i}].metadata`,
          });
      }
      const preset = e.preset ? EXPORT_PRESETS[e.preset] : undefined;
      const dpi = e.dpi ?? (preset && 'dpi' in preset ? preset.dpi : undefined);
      bytes = await encode(img, {
        format: e.format,
        space,
        bitDepth,
        ...(e.quality !== undefined ? { quality: e.quality } : {}),
        ...(dpi ? { dpi } : {}),
        ...(exif ? { exif } : {}),
      });
    }
    await writeFile(file, bytes);
    files.push({
      file,
      format: e.format,
      width: img.width,
      height: img.height,
      bytes: bytes.length,
    });
  }
  return { files, warnings };
}
