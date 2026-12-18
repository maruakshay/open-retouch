import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { readPsd } from 'ag-psd';
import { describe, expect, it } from 'vitest';
import type { EditDocument } from '@openretouch/schema';
import {
  color,
  curveTable,
  decode,
  exportRendered,
  MaskContext,
  newImg,
  parseCube,
  applyLut,
  renderDocument,
  runOp,
  type Img,
} from '@openretouch/core';
import { meanDeltaE, px, tmp, writePng } from './helpers.js';

const ctx = { long: 64, fullLong: 64, luts: new Map() };

/** Solid working-space image. */
const solidImg = (w: number, h: number, rgb: readonly [number, number, number]): Img => {
  const img = newImg(w, h);
  for (let i = 0; i < w * h; i++) img.data.set(rgb, i * 3);
  return img;
};

async function renderFile(
  dir: string,
  doc: Partial<EditDocument> & { source: string },
  proxy?: number,
) {
  const full = { version: 1, ...doc } as EditDocument;
  return renderDocument(full, {
    baseDir: dir,
    root: dir,
    sourcePath: path.join(dir, doc.source),
    ...(proxy ? { proxyLongEdge: proxy } : {}),
  });
}

describe('color management', () => {
  it('decodes sRGB patches to linear Rec.2020', async () => {
    const dir = await tmp();
    const f = await writePng(
      path.join(dir, 'p.png'),
      4,
      1,
      (x) =>
        [
          [255, 0, 0],
          [0, 255, 0],
          [128, 128, 128],
          [255, 255, 255],
        ][x] as [number, number, number],
    );
    const { img } = await decode(f);
    const red = px(img, 0, 0),
      gray = px(img, 2, 0),
      white = px(img, 3, 0);
    expect(red[0]).toBeCloseTo(0.6274, 2);
    expect(red[1]).toBeCloseTo(0.069, 2);
    expect(gray[0]).toBeCloseTo(0.2158, 2);
    expect(white[1]).toBeCloseTo(1, 2);
  });

  it('round-trips every export format within ΔE2000 < 2, each with an embedded profile', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'src.png'), 96, 64, (x, y) => [
      (x * 8) % 256,
      (y * 4) % 256,
      128,
    ]);
    const r = await renderFile(dir, { source: 'src.png' });
    const formats = ['jpg', 'png', 'webp', 'avif', 'tiff'] as const;
    const { files } = await exportRendered({ version: 1, source: 'src.png' }, r, {
      outDir: dir,
      name: 'out',
      sourcePath: path.join(dir, 'src.png'),
      exports: formats.map((format) => ({ format, quality: 95 })),
    });
    expect(files.map((f) => path.extname(f.file))).toEqual([
      '.jpg',
      '.png',
      '.webp',
      '.avif',
      '.tif',
    ]);
    for (const f of files) {
      const meta = await sharp(f.file).metadata();
      expect(meta.icc, f.file).toBeDefined();
      const back = (await decode(f.file)).img;
      expect(meanDeltaE(r.image, back), f.format).toBeLessThan(2);
    }
  });

  it('writes 16-bit PNG and wide-gamut exports', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'src.png'), 32, 32, () => [200, 40, 40]);
    const r = await renderFile(dir, { source: 'src.png' });
    const { files } = await exportRendered({ version: 1, source: 'src.png' }, r, {
      outDir: dir,
      name: 'deep',
      sourcePath: path.join(dir, 'src.png'),
      exports: [{ format: 'png', bitDepth: 16, colorSpace: 'display-p3' }],
    });
    const meta = await sharp(files[0]!.file).metadata();
    expect(meta.depth).toBe('ushort');
    expect(meanDeltaE(r.image, (await decode(files[0]!.file)).img)).toBeLessThan(0.5);
  });

  it('never overwrites the source', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'src.png'), 8, 8, () => [10, 20, 30]);
    const r = await renderFile(dir, { source: 'src.png' });
    await expect(
      exportRendered({ version: 1, source: 'src.png' }, r, {
        outDir: dir,
        name: 'src',
        sourcePath: path.join(dir, 'src.png'),
        exports: [{ format: 'png' }],
      }),
    ).rejects.toMatchObject({ code: 'would_overwrite_source' });
  });
});

describe('ops', () => {
  it('exposure +1 doubles linear light', () => {
    const out = runOp(solidImg(4, 4, [0.1, 0.2, 0.05]), { id: 'e', op: 'exposure', ev: 1 }, ctx);
    expect(px(out, 1, 1)[0]).toBeCloseTo(0.2, 4);
    expect(px(out, 1, 1)[2]).toBeCloseTo(0.1, 4);
  });

  it('an identity render matches the source (ΔE < 0.5)', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'src.png'), 48, 32, (x, y) => [x * 5, y * 7, 90]);
    const r = await renderFile(dir, {
      source: 'src.png',
      steps: [{ id: 'nothing', op: 'exposure', ev: 0 }],
    });
    expect(meanDeltaE(r.image, (await decode(path.join(dir, 'src.png'))).img)).toBeLessThan(0.5);
  });

  it('curves are monotone between monotone points', () => {
    const f = curveTable([
      [0, 0],
      [0.25, 0.4],
      [0.75, 0.8],
      [1, 1],
    ]);
    let prev = -1;
    for (let v = 0; v <= 1; v += 0.01) {
      expect(f(v)).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = f(v);
    }
    expect(f(0.25)).toBeCloseTo(0.4, 3);
  });

  it('parses and applies an identity .cube LUT', () => {
    const rows: string[] = [];
    for (let b = 0; b < 2; b++)
      for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) rows.push(`${r} ${g} ${b}`);
    const lut = parseCube(`TITLE "id"\nLUT_3D_SIZE 2\n${rows.join('\n')}\n`);
    const out = applyLut(lut, 0.3, 0.6, 0.9);
    expect(out[0]).toBeCloseTo(0.3, 5);
    expect(out[2]).toBeCloseTo(0.9, 5);
    expect(() => parseCube('LUT_3D_SIZE 2\n0 0 0\n')).toThrow(/expected 8 rows/);
  });
});

/** Gray background with a bright square in the middle (x, y in 16..47 of 64). */
const squareImg = () => {
  const img = solidImg(64, 64, [0.05, 0.05, 0.05]);
  for (let y = 16; y < 48; y++)
    for (let x = 16; x < 48; x++) img.data.set([0.8, 0.6, 0.2], (y * 64 + x) * 3);
  return img;
};
const at = (p: Float32Array, x: number, y: number) => p[y * 64 + x]!;

describe('selection tools', () => {
  it('path components subtract a hole', () => {
    const m = new MaskContext(squareImg(), {
      ring: {
        type: 'path',
        nodes: [{ at: [0.1, 0.1] }, { at: [0.9, 0.1] }, { at: [0.9, 0.9] }, { at: [0.1, 0.9] }],
        components: [
          {
            op: 'subtract',
            nodes: [{ at: [0.4, 0.4] }, { at: [0.6, 0.4] }, { at: [0.6, 0.6] }, { at: [0.4, 0.6] }],
          },
        ],
      },
    });
    const p = m.get('ring').plane;
    expect(at(p, 12, 12)).toBeGreaterThan(0.99);
    expect(at(p, 32, 32)).toBeLessThan(0.01);
    expect(at(p, 2, 2)).toBeLessThan(0.01);
  });

  it('snap pulls a loose pen outline onto the real edge', () => {
    // Drawn 3 px outside the square; snap should land on x = 16.
    const m = new MaskContext(squareImg(), {
      snapped: {
        type: 'path',
        nodes: [
          { at: [13 / 64, 13 / 64] },
          { at: [51 / 64, 13 / 64] },
          { at: [51 / 64, 51 / 64] },
          { at: [13 / 64, 51 / 64] },
        ],
        snap: { width: 6 / 64, contrast: 10 },
      },
    });
    const p = m.get('snapped').plane;
    expect(at(p, 14, 32)).toBeLessThan(0.3);
    expect(at(p, 18, 32)).toBeGreaterThan(0.7);
  });

  it('magic wand (contiguous) selects only the clicked region', () => {
    const img = squareImg();
    // A second bright patch that is not connected to the first.
    for (let y = 2; y < 8; y++)
      for (let x = 2; x < 8; x++) img.data.set([0.8, 0.6, 0.2], (y * 64 + x) * 3);
    const m = new MaskContext(img, {
      wand: { type: 'magic-wand', points: [{ at: [0.5, 0.5] }], tolerance: 20, contiguous: true },
      all: { type: 'magic-wand', points: [{ at: [0.5, 0.5] }], tolerance: 20, contiguous: false },
    });
    expect(at(m.get('wand').plane, 32, 32)).toBeGreaterThan(0.99);
    expect(at(m.get('wand').plane, 4, 4)).toBeLessThan(0.01);
    expect(at(m.get('all').plane, 4, 4)).toBeGreaterThan(0.99);
  });

  it('quick selection grows a stroke out to the object edge', () => {
    const m = new MaskContext(squareImg(), {
      qs: {
        type: 'quick-selection',
        strokes: [
          {
            points: [
              [0.45, 0.5],
              [0.55, 0.5],
            ],
            size: 0.05,
          },
        ],
      },
    });
    const p = m.get('qs').plane;
    expect(at(p, 20, 20)).toBeGreaterThan(0.8);
    expect(at(p, 44, 44)).toBeGreaterThan(0.8);
    expect(at(p, 5, 5)).toBeLessThan(0.1);
    expect(at(p, 58, 32)).toBeLessThan(0.1);
  });

  it('decontaminate keeps a brightened subject from lighting its soft edge background', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 's.png'), 64, 64, (x, y) =>
      x >= 16 && x < 48 && y >= 16 && y < 48 ? [220, 170, 60] : [20, 30, 80],
    );
    const masks = {
      plain: {
        type: 'polygon',
        points: [
          [0.25, 0.25],
          [0.75, 0.25],
          [0.75, 0.75],
          [0.25, 0.75],
        ],
        refine: { feather: 0.06 },
      },
      clean: {
        type: 'polygon',
        points: [
          [0.25, 0.25],
          [0.75, 0.25],
          [0.75, 0.75],
          [0.25, 0.75],
        ],
        refine: { feather: 0.06, decontaminate: 100 },
      },
    } as EditDocument['masks'];
    const step = (mask: string) => [{ id: 'lift', op: 'exposure' as const, ev: 2, mask }];
    const a = await renderFile(dir, { source: 's.png', masks, steps: step('plain') });
    const b = await renderFile(dir, { source: 's.png', masks, steps: step('clean') });
    // Just outside the square the background should be less contaminated by the lift.
    const blueBg = (img: Img) => px(img, 12, 32);
    const lum = (c: readonly number[]) => color.luma(c[0]!, c[1]!, c[2]!);
    expect(lum(blueBg(b.image))).toBeLessThan(lum(blueBg(a.image)));
  });
});

describe('geometry and layers', () => {
  it('crops to an aspect ratio and rotates 90°', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'g.png'), 120, 80, () => [100, 100, 100]);
    const r = await renderFile(dir, {
      source: 'g.png',
      geometry: { rotate: 90, crop: { aspect: '1:1' } },
    });
    expect([r.image.width, r.image.height]).toEqual([80, 80]);
    const r2 = await renderFile(dir, { source: 'g.png', geometry: { rotate: 90 } });
    expect([r2.image.width, r2.image.height]).toEqual([80, 120]);
  });

  it('a fill layer with a mask and multiply blend darkens only the masked area', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'l.png'), 64, 64, () => [200, 200, 200]);
    const r = await renderFile(dir, {
      source: 'l.png',
      masks: {
        left: {
          type: 'polygon',
          points: [
            [0, 0],
            [0.5, 0],
            [0.5, 1],
            [0, 1],
          ],
          refine: { antiAlias: false },
        },
      },
      layers: [{ id: 'tint', type: 'fill', color: '#808080', blend: 'multiply', mask: 'left' }],
    });
    expect(px(r.image, 10, 32)[0]).toBeLessThan(px(r.image, 54, 32)[0] * 0.7);
  });

  it('writes a layered PSD with one layer per step', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'p.png'), 32, 32, () => [90, 120, 150]);
    const doc = {
      version: 1,
      source: 'p.png',
      steps: [
        { id: 'warm', op: 'white-balance', temperature: 20 },
        { id: 'pop', op: 'contrast', amount: 20 },
      ],
    } as EditDocument;
    const r = await renderDocument(doc, {
      baseDir: dir,
      root: dir,
      sourcePath: path.join(dir, 'p.png'),
      collectStepLayers: true,
    });
    const { files } = await exportRendered(doc, r, {
      outDir: dir,
      name: 'p-out',
      sourcePath: path.join(dir, 'p.png'),
      exports: [{ format: 'psd', layered: true }],
    });
    const psd = readPsd(await readFile(files[0]!.file), {
      skipLayerImageData: true,
      skipCompositeImageData: true,
      skipThumbnail: true,
    });
    expect(psd.children?.map((c) => c.name)).toEqual(['source (retouched)', 'warm', 'pop']);
  });

  it('refuses LUT paths outside the project root', async () => {
    const dir = await tmp();
    await writePng(path.join(dir, 'x.png'), 8, 8, () => [1, 2, 3]);
    await writeFile(
      path.join(dir, 'x.cube'),
      'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
    );
    const sub = path.join(dir, 'sub');
    await expect(
      renderDocument(
        {
          version: 1,
          source: '../x.png',
          steps: [{ id: 'l', op: 'lut', file: '../x.cube' }],
        },
        { baseDir: sub, root: sub, sourcePath: path.join(dir, 'x.png') },
      ),
    ).rejects.toMatchObject({ code: 'path_outside_root' });
  });
});
