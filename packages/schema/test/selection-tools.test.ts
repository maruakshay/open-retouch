/** Photoshop pen and selection tools (D22). */
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  checkSemantics,
  editFileJsonSchema,
  editFileJsonSchemaSlice,
  MASK_TYPES,
  parseDocument,
  type Issue,
} from '@openretouch/schema';

const base = { version: 1, source: 'x.jpg', exports: [{ format: 'png' }] };
const withMask = (mask: object, extra: object = {}) => ({
  ...base,
  masks: { m: mask },
  steps: [{ id: 's', op: 'exposure', ev: 1, mask: 'm' }],
  ...extra,
});

function check(raw: unknown) {
  const parsed = parseDocument(raw);
  if (!parsed.document) return { errors: parsed.issues, warnings: [] as Issue[] };
  const all = checkSemantics(parsed.document);
  return {
    errors: all.filter((i) => i.severity === 'error'),
    warnings: all.filter((i) => i.severity === 'warning'),
  };
}
const ok = { errors: [], warnings: [] };

const square = [{ at: [0.1, 0.1] }, { at: [0.9, 0.1] }, { at: [0.9, 0.9] }, { at: [0.1, 0.9] }];

describe('pen tool', () => {
  it('accepts smooth points, curvature paths with corners, and path components', () => {
    const mask = {
      type: 'path',
      curvature: true,
      nodes: [
        { at: [0.2, 0.2], corner: true },
        { at: [0.5, 0.1] },
        { at: [0.8, 0.3], out: [0.85, 0.5], smooth: true },
        { at: [0.5, 0.9] },
      ],
      components: [
        { op: 'subtract', nodes: [{ at: [0.4, 0.4] }, { at: [0.6, 0.4] }, { at: [0.5, 0.6] }] },
        {
          op: 'combine',
          curvature: true,
          nodes: [{ at: [0.1, 0.8] }, { at: [0.2, 0.7] }, { at: [0.3, 0.9] }],
        },
        { op: 'intersect', nodes: square },
        {
          op: 'exclude',
          nodes: [
            { at: [0, 0], out: [0.2, 0] },
            { at: [0.2, 0.2], in: [0.2, 0] },
          ],
        },
      ],
      snap: { width: 0.008, contrast: 20 },
      refine: {
        radius: 0.004,
        smartRadius: true,
        mode: 'object-aware',
        contrast: 30,
        decontaminate: 50,
        antiAlias: true,
        expand: -0.001,
        feather: 0.002,
      },
    };
    expect(check(withMask(mask))).toEqual(ok);
  });

  it('needs at least 3 nodes in a curvature path or component', () => {
    const { errors } = check(
      withMask({
        type: 'path',
        nodes: square,
        components: [{ op: 'subtract', nodes: [{ at: [0.4, 0.4] }, { at: [0.6, 0.4] }] }],
      }),
    );
    expect(errors.map((e) => [e.path, e.message])).toEqual([
      ['masks.m.components[0].nodes', 'a path with only corner points needs at least 3 nodes'],
    ]);
    expect(
      check(
        withMask({
          type: 'path',
          curvature: true,
          nodes: [{ at: [0, 0], out: [1, 0] }, { at: [1, 1] }],
        }),
      ).errors,
    ).toHaveLength(1);
  });

  it('suggests the Photoshop path operation names', () => {
    const { errors } = check(
      withMask({ type: 'path', nodes: square, components: [{ op: 'add', nodes: square }] }),
    );
    expect(errors[0]?.path).toBe('masks.m.components[0].op');
  });

  it('warns when a smooth point has handles that are not on one line', () => {
    const { warnings } = check(
      withMask({
        type: 'path',
        nodes: [
          { at: [0.5, 0.1], in: [0.3, 0.1], out: [0.7, 0.1], smooth: true },
          { at: [0.9, 0.5], in: [0.9, 0.3], out: [1, 0.5], smooth: true },
          { at: [0.5, 0.9] },
        ],
      }),
    );
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'smooth_handles_adjusted',
        path: 'masks.m.nodes[1]',
        maskName: 'm',
      }),
    ]);
  });

  it('limits the magnetic width and contrast like Photoshop', () => {
    const msgs = (snap: object) =>
      check(withMask({ type: 'path', nodes: square, snap })).errors.map((e) => e.path);
    expect(msgs({ width: 0.1 })).toEqual(['masks.m.snap.width']);
    expect(msgs({ width: 0.01, contrast: 0 })).toEqual(['masks.m.snap.contrast']);
    expect(msgs({ width: 0.01, contrast: 100 })).toEqual([]);
  });

  it('accepts curvature on inline retouch regions', () => {
    const doc = {
      ...base,
      retouch: [
        {
          id: 'r',
          op: 'heal',
          region: {
            type: 'path',
            curvature: true,
            nodes: [{ at: [0.1, 0.1] }, { at: [0.2, 0.1] }, { at: [0.15, 0.2] }],
          },
        },
      ],
    };
    expect(check(doc).errors).toEqual([]);
  });
});

describe('selection tools', () => {
  it('adds magic-wand and quick-selection mask types', () => {
    expect(MASK_TYPES).toEqual(expect.arrayContaining(['magic-wand', 'quick-selection']));
    expect(
      check(
        withMask({
          type: 'magic-wand',
          points: [{ at: [0.5, 0.1] }, { at: [0.6, 0.2], mode: 'subtract' }],
          tolerance: 40,
          contiguous: false,
          sampleSize: '5x5',
          refine: { antiAlias: true },
        }),
      ),
    ).toEqual(ok);
    expect(
      check(
        withMask({
          type: 'quick-selection',
          strokes: [
            {
              points: [
                [0.4, 0.5],
                [0.6, 0.5],
              ],
              size: 0.05,
            },
            { points: [[0.5, 0.7]], size: 0.02, erase: true },
          ],
          enhanceEdge: true,
        }),
      ),
    ).toEqual(ok);
  });

  it('uses Photoshop ranges: tolerance 0–255, sample sizes', () => {
    const paths = (m: object) =>
      check(withMask({ type: 'magic-wand', points: [{ at: [0.5, 0.5] }], ...m })).errors.map(
        (e) => e.path,
      );
    expect(paths({ tolerance: 256 })).toEqual(['masks.m.tolerance']);
    expect(paths({ tolerance: 2.5 })).toEqual(['masks.m.tolerance']);
    expect(paths({ sampleSize: '7x7' })).toEqual(['masks.m.sampleSize']);
  });

  it('checks Select and Mask ranges', () => {
    const paths = (refine: object) =>
      check(withMask({ type: 'radial', center: [0.5, 0.5], radius: 0.2, refine })).errors.map(
        (e) => e.path,
      );
    expect(paths({ contrast: 101 })).toEqual(['masks.m.refine.contrast']);
    expect(paths({ decontaminate: -1 })).toEqual(['masks.m.refine.decontaminate']);
    expect(paths({ mode: 'hair' })).toEqual(['masks.m.refine.mode']);
  });

  it('warns about image-specific selections in a look', () => {
    const { warnings } = check({
      version: 1,
      kind: 'look',
      masks: { w: { type: 'magic-wand', points: [{ at: [0.5, 0.1] }] } },
      steps: [{ id: 's', op: 'exposure', ev: 1, mask: 'w' }],
    });
    expect(warnings.map((w) => w.code)).toEqual(['image_specific_in_look']);
  });

  it('JSON Schema agrees, and mask slices are available', () => {
    const validate = new Ajv2020({ strict: false }).compile(editFileJsonSchema());
    const doc = withMask({
      type: 'path',
      nodes: square,
      components: [
        { op: 'subtract', nodes: [{ at: [0.4, 0.4] }, { at: [0.6, 0.4] }, { at: [0.5, 0.6] }] },
      ],
      snap: { width: 0.01 },
    });
    expect(validate(doc), JSON.stringify(validate.errors?.[0])).toBe(true);
    expect(
      validate(withMask({ type: 'magic-wand', points: [{ at: [0.5, 0.5] }], tolerance: 300 })),
    ).toBe(false);
    expect(editFileJsonSchemaSlice('mask:magic-wand')?.title).toBe('MagicWandMask');
    expect(editFileJsonSchemaSlice('mask:quick-selection')?.title).toBe('QuickSelectionMask');
    expect(editFileJsonSchemaSlice('mask:path')?.$defs).toHaveProperty('PathComponent');
  });
});
