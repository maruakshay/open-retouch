/** Photoshop-style layers (D21). */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  checkSemantics,
  editFileJsonSchema,
  editFileJsonSchemaSlice,
  fileReferences,
  LAYER_TYPES,
  mergeDocuments,
  parseDocument,
  schemaCatalog,
  type EditDocument,
  type Issue,
} from '@openretouch/schema';
import { loadEditFile } from '@openretouch/schema/node';

const base = { version: 1, source: 'x.jpg', exports: [{ format: 'png' }] };
const gradient = {
  from: [0, 0],
  to: [1, 1],
  stops: [
    { at: 0, color: '#000000' },
    { at: 1, color: '#ffffff', opacity: 0.5 },
  ],
};

function check(raw: unknown) {
  const parsed = parseDocument(raw);
  if (!parsed.document) return { errors: parsed.issues, warnings: [] as Issue[] };
  const all = checkSemantics(parsed.document);
  return {
    errors: all.filter((i) => i.severity === 'error'),
    warnings: all.filter((i) => i.severity === 'warning'),
  };
}

const fullStack = {
  ...base,
  masks: { subject: { type: 'ai-subject' } },
  layers: [
    {
      id: 'sky',
      type: 'image',
      file: 'sky.jpg',
      mask: 'subject',
      blend: 'multiply',
      transform: { at: [0.5, 0.3], scale: [1.2, 1], rotate: -3, flip: { horizontal: true } },
      steps: [{ id: 'sky-tone', op: 'exposure', ev: -0.3 }],
    },
    {
      id: 'tint',
      type: 'adjustment',
      clip: true,
      steps: [{ id: 'tint-grade', op: 'color-grade', global: { hue: 30, saturation: 10 } }],
    },
    {
      id: 'wash',
      type: 'fill',
      gradient: { ...gradient, kind: 'radial' },
      blend: 'soft-light',
      opacity: 0.4,
    },
    { id: 'paper', type: 'fill', pattern: { file: 'paper.png', scale: 0.5 }, blend: 'overlay' },
    {
      id: 'badge',
      type: 'group',
      blend: 'pass-through',
      transform: {
        corners: [
          [0.1, 0.1],
          [0.4, 0.12],
          [0.42, 0.3],
          [0.1, 0.28],
        ],
      },
      layers: [
        {
          id: 'pill',
          type: 'shape',
          shape: { kind: 'rectangle', box: [0.1, 0.1, 0.4, 0.3], radius: 0.02 },
          color: '#e11d48',
        },
        {
          id: 'star',
          type: 'shape',
          shape: { kind: 'polygon', center: [0.2, 0.2], radius: 0.03, sides: 5, star: 50 },
          gradient,
        },
        {
          id: 'rule',
          type: 'shape',
          shape: { kind: 'line', from: [0.1, 0.32], to: [0.4, 0.32] },
          stroke: { width: 0.002, dash: [0.01, 0.005], cap: 'round' },
        },
        {
          id: 'blob',
          type: 'shape',
          shape: {
            kind: 'path',
            nodes: [
              { at: [0.3, 0.1], out: [0.4, 0.1] },
              { at: [0.35, 0.25], in: [0.4, 0.2] },
              { at: [0.25, 0.2] },
            ],
          },
          color: '#000000',
          clip: true,
        },
        {
          id: 'ring',
          type: 'shape',
          shape: { kind: 'ellipse', box: [0.15, 0.15, 0.25, 0.25] },
          stroke: { width: 0.003, position: 'outside' },
        },
      ],
    },
    {
      id: 'title',
      type: 'text',
      text: 'GOLDEN\nHOUR',
      font: 'Inter',
      fontFile: 'fonts/Inter.ttf',
      weight: 800,
      size: 0.08,
      color: '#ffffff',
      align: 'center',
      tracking: 200,
      leading: 1.1,
      caps: 'all-caps',
      transform: { at: [0.5, 0.12] },
      effects: {
        dropShadow: { color: '#000000', opacity: 0.6, angle: 120, distance: 0.004, size: 0.01 },
        stroke: { width: 0.002, color: '#000000', position: 'outside' },
        outerGlow: { color: '#ffb347', size: 0.02 },
        bevel: { style: 'inner', depth: 120 },
      },
    },
  ],
};

describe('layers', () => {
  it('accepts every layer type, blend modes, effects and transforms', () => {
    expect(check(fullStack)).toEqual({ errors: [], warnings: [] });
    expect(LAYER_TYPES).toEqual(['image', 'text', 'shape', 'fill', 'adjustment', 'group']);
    expect(schemaCatalog().layers).toEqual(LAYER_TYPES);
  });

  it('suggests the right layer type and fields', () => {
    const { errors } = check({
      ...base,
      layers: [
        { id: 'a', type: 'txt', text: 'x' },
        { id: 'b', type: 'text', text: 'x', font: 'Inter', size: 0.1, colr: '#ffffff' },
      ],
    });
    expect(errors[0]).toMatchObject({
      code: 'unknown_layer_type',
      path: 'layers[0].type',
      layerId: 'a',
    });
    expect(errors[0]?.hint).toContain('Did you mean "text"?');
    expect(errors[1]).toMatchObject({ code: 'unknown_field', path: 'layers[1]', layerId: 'b' });
    expect(errors[1]?.hint).toContain('Did you mean "color"?');
    expect(errors).toHaveLength(2);
  });

  it('reports step typos inside layers with layer and step ids', () => {
    const { errors } = check({
      ...base,
      layers: [
        {
          id: 'adj',
          type: 'adjustment',
          steps: [
            {
              id: 'c',
              op: 'curvs',
              rgb: [
                [0, 0],
                [1, 1],
              ],
            },
          ],
        },
      ],
    });
    expect(errors[0]).toMatchObject({
      code: 'unknown_op',
      path: 'layers[0].steps[0].op',
      layerId: 'adj',
      stepId: 'c',
    });
    expect(errors[0]?.hint).toContain('Did you mean "curves"?');
  });

  it('requires unique ids across retouch, steps, layers and layer steps', () => {
    const { errors } = check({
      ...base,
      steps: [{ id: 'tone', op: 'exposure', ev: 1 }],
      layers: [
        { id: 'tone', type: 'fill', color: '#000000' },
        {
          id: 'g',
          type: 'group',
          layers: [
            { id: 'x', type: 'adjustment', steps: [{ id: 'g', op: 'contrast', amount: 5 }] },
          ],
        },
      ],
    });
    expect(errors.map((e) => [e.code, e.path])).toEqual([
      ['duplicate_id', 'layers[0].id'],
      ['duplicate_id', 'layers[1].id'],
    ]);
  });

  it('checks mask references in layers and counts them as used', () => {
    const doc = {
      ...base,
      masks: {
        a: { type: 'radial', center: [0.5, 0.5], radius: 0.2 },
        b: { type: 'radial', center: [0.5, 0.5], radius: 0.3 },
      },
      layers: [
        { id: 'f', type: 'fill', color: '#000000', mask: 'a' },
        { id: 'adj', type: 'adjustment', steps: [{ id: 's', op: 'exposure', ev: 1, mask: 'bb' }] },
      ],
    };
    const { errors } = check(doc);
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'unknown_mask',
        path: 'layers[1].steps[0].mask',
        layerId: 'adj',
        stepId: 's',
      }),
    ]);
    expect(errors[0]?.hint).toContain('Did you mean "b"?');
    const fixed = check({
      ...doc,
      layers: [
        doc.layers[0],
        { ...doc.layers[1], steps: [{ id: 's', op: 'exposure', ev: 1, mask: 'b' }] },
      ],
    });
    expect(fixed).toEqual({ errors: [], warnings: [] });
  });

  it('warns about clipping masks with nothing below and hidden layers', () => {
    const { warnings } = check({
      ...base,
      layers: [
        { id: 'c', type: 'fill', color: '#000000', clip: true },
        { id: 'h', type: 'fill', color: '#ffffff', enabled: false },
      ],
    });
    expect(warnings.map((w) => [w.code, w.path])).toEqual([
      ['clip_without_base', 'layers[0].clip'],
      ['disabled_step', 'layers[1].enabled'],
    ]);
  });

  it('enforces shape, fill and gradient rules', () => {
    const msgs = (layer: object) =>
      check({ ...base, layers: [layer] }).errors.map((e) => e.message);
    expect(msgs({ id: 's', type: 'shape', shape: { kind: 'ellipse', box: [0, 0, 1, 1] } })).toEqual(
      ['a shape needs "color", "gradient" or "stroke" to be visible'],
    );
    expect(msgs({ id: 'f', type: 'fill', color: '#000000', gradient })).toEqual([
      'a fill layer needs exactly one of "color", "gradient" or "pattern"',
    ]);
    expect(
      msgs({
        id: 'f',
        type: 'fill',
        gradient: { ...gradient, stops: [...gradient.stops].reverse() },
      }),
    ).toEqual(['gradient stops must be sorted by "at"']);
    expect(msgs({ id: 'f', type: 'fill', color: '#000000', blend: 'dissolve' })).toEqual([]);
    expect(msgs({ id: 'f', type: 'fill', color: '#000000', blend: 'pass-through' }).length).toBe(1);
  });

  it('merges layers by id across extends', () => {
    const merged = mergeDocuments(
      {
        version: 1,
        kind: 'look',
        layers: [{ id: 'mark', type: 'text', text: '© me', font: 'Inter', size: 0.02 }],
      },
      {
        version: 1,
        source: 'x.jpg',
        layers: [
          { id: 'mark', type: 'text', text: '© me', font: 'Inter', size: 0.02, opacity: 0.5 },
          { id: 'frame', type: 'fill', color: '#ffffff' },
        ],
      } satisfies EditDocument,
    );
    expect(merged.layers?.map((l) => [l.id, l.opacity])).toEqual([
      ['mark', 0.5],
      ['frame', undefined],
    ]);
  });

  it('lists every referenced file, nested ones included', () => {
    const doc = parseDocument(fullStack).document!;
    expect(fileReferences(doc).map((r) => [r.path, r.what, r.layerId])).toEqual([
      ['layers[0].file', 'image layer', 'sky'],
      ['layers[3].pattern.file', 'pattern', 'paper'],
      ['layers[5].fontFile', 'font', 'title'],
    ]);
  });

  it('has small schema slices per layer type, with steps as a pointer', () => {
    for (const type of LAYER_TYPES) {
      const slice = editFileJsonSchemaSlice(`layer:${type}`);
      expect(slice?.title).toBe(`${type[0]!.toUpperCase()}${type.slice(1)}Layer`);
      expect(JSON.stringify(slice).length, type).toBeLessThan(16000);
    }
    expect(editFileJsonSchemaSlice('text')?.title).toBe('TextLayer');
    expect(editFileJsonSchemaSlice('effects')?.title).toBe('LayerEffects');
  });

  it('the JSON Schema accepts the same layered document (recursive groups)', () => {
    const validate = new Ajv2020({ strict: false }).compile(editFileJsonSchema());
    expect(validate(fullStack), JSON.stringify(validate.errors?.[0])).toBe(true);
    expect(validate({ ...base, layers: [{ id: 'x', type: 'blur' }] })).toBe(false);
  });
});

describe('layer files on disk', () => {
  async function project() {
    const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-'));
    const proj = path.join(dir, 'proj');
    await mkdir(path.join(proj, 'looks', 'assets'), { recursive: true });
    await writeFile(path.join(proj, 'img.png'), 'x');
    await writeFile(path.join(proj, 'looks', 'assets', 'logo.png'), 'x');
    await writeFile(path.join(dir, 'secret.png'), 'x');
    return { dir, proj };
  }

  it('checks placed images exist and stay inside the project root', async () => {
    const { proj } = await project();
    const file = path.join(proj, 'e.json');
    await writeFile(
      file,
      JSON.stringify({
        ...base,
        source: 'img.png',
        layers: [
          { id: 'missing', type: 'image', file: 'nope.png' },
          { id: 'escape', type: 'image', file: '../secret.png' },
        ],
      }),
    );
    const r = await loadEditFile(file, { root: proj });
    expect(r.errors.map((e) => [e.code, e.path, e.layerId])).toEqual([
      ['file_not_found', 'layers[0].file', 'missing'],
      ['path_outside_root', 'layers[1].file', 'escape'],
    ]);
  });

  it('rebases layer files declared in an extended look', async () => {
    const { proj } = await project();
    await writeFile(
      path.join(proj, 'looks', 'brand.json'),
      JSON.stringify({
        version: 1,
        kind: 'look',
        layers: [{ id: 'logo', type: 'image', file: 'assets/logo.png', opacity: 0.8 }],
      }),
    );
    const file = path.join(proj, 'e.json');
    await writeFile(
      file,
      JSON.stringify({ ...base, source: 'img.png', extends: 'looks/brand.json' }),
    );
    const r = await loadEditFile(file, { root: proj });
    expect(r.errors).toEqual([]);
    expect(r.document?.layers?.[0]).toMatchObject({ id: 'logo', file: 'looks/assets/logo.png' });
  });
});
