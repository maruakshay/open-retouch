/** Tests for the Phase 0.1 amendments (review fixes). */
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  checkSemantics,
  editFileJsonSchema,
  editFileJsonSchemaSlice,
  mergeDocuments,
  migrate,
  parseDocument,
  schemaCatalog,
  sliceNames,
  STEP_OPS,
  RETOUCH_OPS,
  MASK_TYPES,
  type EditDocument,
  type Issue,
  type Migration,
} from '@openretouch/schema';
import { loadEditFile } from '@openretouch/schema/node';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const base = { version: 1, source: 'x.jpg' };
const codes = (issues: Issue[]) => issues.map((i) => i.code);

function errorsOf(raw: unknown): Issue[] {
  const parsed = parseDocument(raw);
  if (!parsed.document) return parsed.issues;
  return checkSemantics(parsed.document).filter((i) => i.severity === 'error');
}

async function project() {
  const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-'));
  await mkdir(path.join(dir, 'proj'), { recursive: true });
  await writeFile(path.join(dir, 'proj', 'img.png'), 'x');
  await writeFile(path.join(dir, 'outside.png'), 'x');
  await writeFile(path.join(dir, 'outside.cube'), 'LUT_3D_SIZE 2\n');
  return { dir, proj: path.join(dir, 'proj') };
}

describe('retouch stage', () => {
  it('accepts cleanup ops in "retouch" and rejects them in "steps" with a move hint', () => {
    const region = { type: 'box', box: [0.1, 0.1, 0.2, 0.2] };
    expect(errorsOf({ ...base, retouch: [{ id: 'r', op: 'inpaint', region, seed: 3 }] })).toEqual(
      [],
    );
    const [inSteps] = errorsOf({ ...base, steps: [{ id: 'r', op: 'heal', region }] });
    expect(inSteps).toMatchObject({ code: 'wrong_list', path: 'steps[0].op', stepId: 'r' });
    expect(inSteps?.hint).toContain('"retouch"');
    const [inRetouch] = errorsOf({ ...base, retouch: [{ id: 'e', op: 'exposure', ev: 1 }] });
    expect(inRetouch).toMatchObject({ code: 'wrong_list', path: 'retouch[0].op' });
  });

  it('retouch ops have no mask or blend (regions select the area)', () => {
    const issues = errorsOf({
      ...base,
      retouch: [
        { id: 'h', op: 'heal', region: { type: 'box', box: [0, 0, 0.1, 0.1] }, blend: 'color' },
      ],
    });
    expect(issues[0]).toMatchObject({ code: 'unknown_field', path: 'retouch[0]' });
  });

  it('requires ids to be unique across retouch and steps', () => {
    const issues = errorsOf({
      ...base,
      retouch: [{ id: 'a', op: 'heal', region: { type: 'box', box: [0, 0, 0.1, 0.1] } }],
      steps: [{ id: 'a', op: 'exposure', ev: 1 }],
    });
    expect(issues[0]).toMatchObject({ code: 'duplicate_id', path: 'steps[0].id' });
    expect(issues[0]?.message).toContain('retouch[0]');
  });

  it('warns when a look contains retouch operations', () => {
    const parsed = parseDocument({
      version: 1,
      kind: 'look',
      retouch: [{ id: 'h', op: 'heal', region: { type: 'box', box: [0, 0, 0.1, 0.1] } }],
    });
    expect(codes(checkSemantics(parsed.document!))).toEqual(['image_specific_in_look']);
  });

  it('merges retouch by id across extends', () => {
    const box = { type: 'box' as const, box: [0, 0, 0.1, 0.1] as [number, number, number, number] };
    const merged = mergeDocuments(
      { version: 1, kind: 'look', retouch: [{ id: 'a', op: 'heal', region: box }] },
      {
        version: 1,
        source: 'x.jpg',
        retouch: [
          { id: 'a', op: 'heal', region: box, opacity: 0.5 },
          { id: 'b', op: 'heal', region: box },
        ],
      } satisfies EditDocument,
    );
    expect(merged.retouch?.map((r) => [r.id, r.opacity])).toEqual([
      ['a', 0.5],
      ['b', undefined],
    ]);
  });
});

describe('creative amendments', () => {
  it('lets mask geometry extend past the frame (−1…2) but keeps boxes and regions inside', () => {
    expect(
      errorsOf({
        ...base,
        masks: {
          g: { type: 'linear-gradient', from: [0.5, -0.2], to: [0.5, 0.4] },
          r: { type: 'radial', center: [1.2, -0.1], radius: 0.6 },
          p: {
            type: 'polygon',
            points: [
              [-0.5, 0],
              [1.5, 0],
              [0.5, 1.8],
            ],
          },
        },
        steps: ['g', 'r', 'p'].map((m) => ({ id: `s-${m}`, op: 'exposure', ev: 0.1, mask: m })),
      }),
    ).toEqual([]);
    expect(
      errorsOf({
        ...base,
        masks: { g: { type: 'linear-gradient', from: [0, -1.5], to: [0, 0] } },
      })[0]?.path,
    ).toBe('masks.g.from[1]');
    expect(
      errorsOf({
        ...base,
        retouch: [{ id: 'h', op: 'heal', region: { type: 'box', box: [-0.1, 0, 0.1, 0.1] } }],
      })[0]?.path,
    ).toBe('retouch[0].region.box[0]');
  });

  it('accepts blend modes on steps', () => {
    const step = (blend: string) =>
      errorsOf({
        ...base,
        steps: [
          {
            id: 'c',
            op: 'curves',
            rgb: [
              [0, 0],
              [1, 1],
            ],
            blend,
          },
        ],
      });
    expect(step('luminosity')).toEqual([]);
    expect(step('soft-light')).toEqual([]);
    expect(step('dissolve')[0]?.path).toBe('steps[0].blend');
  });

  it('accepts texture, dehaze and color-grade, and checks color-grade content', () => {
    expect(
      errorsOf({
        ...base,
        steps: [
          { id: 't', op: 'texture', amount: -20 },
          { id: 'd', op: 'dehaze', amount: 15 },
          {
            id: 'g',
            op: 'color-grade',
            shadows: { hue: 200, saturation: 12 },
            highlights: { hue: 40, saturation: 10, luminance: 5 },
            blending: 60,
            balance: -10,
          },
        ],
      }),
    ).toEqual([]);
    expect(errorsOf({ ...base, steps: [{ id: 'g', op: 'color-grade' }] })[0]?.message).toContain(
      'at least one',
    );
    expect(
      errorsOf({
        ...base,
        steps: [{ id: 'g', op: 'color-grade', shadows: { hue: 400, saturation: 5 } }],
      })[0]?.path,
    ).toBe('steps[0].shadows.hue');
  });

  it('accepts perspective correction and per-export output sharpening', () => {
    expect(
      errorsOf({
        ...base,
        geometry: { perspective: { vertical: 15, horizontal: -5, scale: 95 } },
        exports: [
          { format: 'jpg', sharpen: 'screen' },
          { format: 'tiff', sharpen: { medium: 'glossy', amount: 'high' } },
        ],
      }),
    ).toEqual([]);
    expect(errorsOf({ ...base, exports: [{ format: 'jpg', sharpen: 'canvas' }] })[0]?.path).toBe(
      'exports[0].sharpen',
    );
  });
});

describe('migrations', () => {
  const v0to1: Migration = {
    from: 0,
    description: 'rename "adjustments" to "steps"',
    up: ({ adjustments, ...rest }) => ({ ...rest, steps: adjustments }),
  };

  it('leaves current documents untouched', () => {
    const doc = { ...base };
    const r = migrate(doc);
    expect(r).toMatchObject({ fromVersion: 1, toVersion: 1, applied: [], issues: [] });
    expect(r.document).toBe(doc);
  });

  it('applies a migration chain on a copy', () => {
    const old = { version: 0, source: 'x.jpg', adjustments: [{ id: 'e', op: 'exposure', ev: 1 }] };
    const r = migrate(old, [v0to1]);
    expect(r.applied).toEqual(['v0 → v1: rename "adjustments" to "steps"']);
    expect(r.document).toEqual({ version: 1, source: 'x.jpg', steps: old.adjustments });
    expect(old.version).toBe(0); // input not mutated
    expect(parseDocument(r.document).issues).toEqual([]);
  });

  it('rejects newer versions and versions with no migration path', () => {
    expect(codes(migrate({ version: 9 }).issues)).toEqual(['unsupported_version']);
    expect(migrate({ version: 9 }).issues[0]?.hint).toContain('Upgrade openretouch');
    expect(codes(migrate({ version: 0 }).issues)).toEqual(['unsupported_version']);
  });

  it('leaves non-numeric versions for the schema to report', () => {
    expect(migrate({ version: 'one' }).issues).toEqual([]);
    expect(errorsOf({ version: 'one', source: 'x.jpg' })[0]?.path).toBe('version');
  });

  it('the loader reports a too-new file as unsupported_version', async () => {
    const { proj } = await project();
    await writeFile(path.join(proj, 'e.json'), JSON.stringify({ version: 2, source: 'img.png' }));
    expect(codes((await loadEditFile(path.join(proj, 'e.json'))).errors)).toEqual([
      'unsupported_version',
    ]);
  });
});

describe('project-root path policy', () => {
  it('rejects source, LUT and extends paths that escape the root', async () => {
    const { proj } = await project();
    await writeFile(path.join(proj, 'look.json'), JSON.stringify({ version: 1, kind: 'look' }));
    const cases: [object, string][] = [
      [{ ...base, source: '../outside.png' }, 'source'],
      [{ ...base, source: path.join(proj, '..', 'outside.png') }, 'source'],
      [
        { ...base, source: 'img.png', steps: [{ id: 'l', op: 'lut', file: '../outside.cube' }] },
        'steps[0].file',
      ],
      [{ ...base, source: 'img.png', extends: '../../etc/look.json' }, 'extends'],
    ];
    for (const [doc, where] of cases) {
      await writeFile(path.join(proj, 'e.json'), JSON.stringify(doc));
      const r = await loadEditFile(path.join(proj, 'e.json'), { root: proj });
      expect(r.errors.map((e) => [e.code, e.path])).toContainEqual(['path_outside_root', where]);
    }
  });

  it('checks the policy even with checkFiles: false, and allows opt-out', async () => {
    const { proj } = await project();
    await writeFile(
      path.join(proj, 'e.json'),
      JSON.stringify({ ...base, source: '../outside.png' }),
    );
    const file = path.join(proj, 'e.json');
    expect(codes((await loadEditFile(file, { root: proj, checkFiles: false })).errors)).toEqual([
      'path_outside_root',
    ]);
    expect((await loadEditFile(file, { root: proj, allowOutsideRoot: true })).ok).toBe(true);
  });

  it('follows symlinks when checking containment', async () => {
    const { dir, proj } = await project();
    try {
      await symlink(path.join(dir, 'outside.png'), path.join(proj, 'link.png'));
    } catch {
      return; // symlinks need privileges on some Windows setups
    }
    await writeFile(path.join(proj, 'e.json'), JSON.stringify({ ...base, source: 'link.png' }));
    const r = await loadEditFile(path.join(proj, 'e.json'), { root: proj });
    expect(codes(r.errors)).toEqual(['path_outside_root']);
  });

  it('defaults the root to the edit file directory when it is outside the cwd', async () => {
    const { proj } = await project();
    await writeFile(path.join(proj, 'e.json'), JSON.stringify({ ...base, source: 'img.png' }));
    const r = await loadEditFile(path.join(proj, 'e.json'));
    expect(r.root).toBe(proj);
    expect(r.errors).toEqual([]);
  });
});

describe('unused masks', () => {
  it('flags masks used only by an unused combine; counts masks reached through a used one', () => {
    const parsed = parseDocument({
      ...base,
      exports: [{ format: 'jpg' }],
      masks: {
        a: { type: 'radial', center: [0.5, 0.5], radius: 0.2 },
        b: { type: 'radial', center: [0.2, 0.2], radius: 0.2 },
        'unused-combo': { type: 'combine', op: 'add', masks: ['a', 'b'] },
        c: { type: 'radial', center: [0.8, 0.8], radius: 0.2 },
        d: { type: 'radial', center: [0.8, 0.2], radius: 0.2 },
        'used-combo': { type: 'combine', op: 'subtract', masks: ['c', 'd'] },
      },
      steps: [{ id: 's', op: 'exposure', ev: 0.2, mask: 'used-combo' }],
    });
    const unused = checkSemantics(parsed.document!)
      .filter((i) => i.code === 'unused_mask')
      .map((i) => i.maskName);
    expect(unused).toEqual(['a', 'b', 'unused-combo']);
  });
});

describe('pure entry point', () => {
  it('nothing reachable from @openretouch/schema imports Node built-ins', async () => {
    const srcDir = path.join(repo, 'packages/schema/src');
    const nodeOnly = new Set(['load.ts', 'node.ts']);
    for (const file of await readdir(srcDir)) {
      if (nodeOnly.has(file)) continue;
      const text = await readFile(path.join(srcDir, file), 'utf8');
      expect(text, file).not.toMatch(/from ['"]node:/);
      expect(text, file).not.toMatch(/from ['"]\.\/(load|node)\.js['"]/);
    }
  });
});

describe('schema slices and catalog', () => {
  it('lists every op, retouch op and mask type', () => {
    const c = schemaCatalog();
    expect(c.steps).toEqual(STEP_OPS);
    expect(c.retouch).toEqual(RETOUCH_OPS);
    expect(c.masks).toEqual(MASK_TYPES);
  });

  it('returns a small self-contained slice for every name', () => {
    const fullSize = JSON.stringify(editFileJsonSchema()).length;
    for (const name of Object.keys(sliceNames())) {
      const slice = editFileJsonSchemaSlice(name);
      expect(slice, name).toBeDefined();
      const text = JSON.stringify(slice);
      expect(text.length, name).toBeLessThan(fullSize / 4);
      const defs = (slice!.$defs ?? {}) as Record<string, unknown>;
      const refs = [...text.matchAll(/"\$ref":"#\/\$defs\/(\w+)"/g)].map((m) => m[1]!);
      expect(
        refs.filter((r) => !(r in defs)),
        name,
      ).toEqual([]);
    }
  });

  it('resolves shortcuts and rejects unknown names', () => {
    expect(editFileJsonSchemaSlice('exposure')?.title).toBe('ExposureStep');
    expect(editFileJsonSchemaSlice('heal')?.title).toBe('HealRetouch');
    expect(editFileJsonSchemaSlice('radial')?.title).toBe('RadialMask');
    expect(editFileJsonSchemaSlice('mask:polygon')?.title).toBe('PolygonMask');
    expect(editFileJsonSchemaSlice('geometry')?.title).toBe('Geometry');
    expect(editFileJsonSchemaSlice('nope')).toBeUndefined();
  });
});

describe('Zod ↔ JSON Schema parity', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(editFileJsonSchema());

  const valid: [string, unknown][] = [
    ['minimal', base],
    [
      'everything',
      {
        ...base,
        kind: 'edit',
        masks: {
          g: {
            type: 'linear-gradient',
            from: [0.5, -0.2],
            to: [0.5, 0.5],
            refine: { feather: 0.01 },
          },
          s: { type: 'ai-segment', prompt: { box: [0, 0, 1, 0.4] } },
          c: { type: 'combine', op: 'add', masks: ['g', 's'], invert: true },
        },
        retouch: [{ id: 'r', op: 'generative-fill', region: 'g', prompt: 'grass', seed: 1 }],
        steps: [
          { id: 'a', op: 'color-grade', global: { hue: 30, saturation: 5 }, blend: 'color' },
          { id: 'b', op: 'hsl', ranges: { orange: { saturation: -10 } }, mask: 'c' },
        ],
        geometry: { rotate: 90, perspective: { vertical: 10 }, crop: { aspect: '4:5' } },
        exports: [{ format: 'png', bitDepth: 16, sharpen: { medium: 'screen' } }],
      },
    ],
    ['look', { version: 1, kind: 'look', steps: [{ id: 'x', op: 'texture', amount: -10 }] }],
  ];
  const invalid: [string, unknown][] = [
    ['unknown op', { ...base, steps: [{ id: 'x', op: 'blur' }] }],
    ['unknown field', { ...base, stepz: [] }],
    ['out of range', { ...base, steps: [{ id: 'x', op: 'exposure', ev: 9 }] }],
    ['retouch op in steps', { ...base, steps: [{ id: 'x', op: 'heal', region: 'm' }] }],
    ['look with source', { version: 1, kind: 'look', source: 'x.jpg' }],
    ['wrong version', { version: 2, source: 'x.jpg' }],
    ['bad blend', { ...base, steps: [{ id: 'x', op: 'contrast', amount: 5, blend: 'dissolve' }] }],
  ];

  it.each(valid)('both accept: %s', (_name, doc) => {
    expect(parseDocument(doc).issues).toEqual([]);
    expect(validate(doc), JSON.stringify(validate.errors?.[0])).toBe(true);
  });

  it.each(invalid)('both reject: %s', (_name, doc) => {
    expect(parseDocument(doc).issues.length).toBeGreaterThan(0);
    expect(validate(doc)).toBe(false);
  });

  it('accepts every example file', async () => {
    for (const name of [
      'basic.json',
      'with-look.json',
      'looks/warm-film.json',
      'retouch.json',
      'layers.json',
    ]) {
      const doc = JSON.parse(await readFile(path.join(repo, 'examples', name), 'utf8')) as unknown;
      expect(validate(doc), name).toBe(true);
    }
  });
});

describe('pen-tool path masks', () => {
  const curve = {
    type: 'path',
    nodes: [
      { at: [0.3, 0.2], out: [0.45, 0.1] },
      { at: [0.7, 0.3], in: [0.6, 0.15], out: [0.8, 0.5] },
      { at: [0.5, 0.9] },
    ],
  };

  it('accepts anchors with and without Bézier handles, off-canvas allowed', () => {
    const mask = {
      ...curve,
      nodes: [...curve.nodes, { at: [-0.1, 1.2] }],
      refine: { feather: 0.002 },
    };
    expect(
      errorsOf({
        ...base,
        masks: { cut: mask },
        steps: [{ id: 'e', op: 'exposure', ev: 1, mask: 'cut' }],
      }),
    ).toEqual([]);
  });

  it('allows a two-anchor curved path but not a two-anchor straight one', () => {
    const lens = {
      type: 'path',
      nodes: [
        { at: [0.2, 0.5], out: [0.2, 0.2], in: [0.2, 0.8] },
        { at: [0.8, 0.5], in: [0.8, 0.2], out: [0.8, 0.8] },
      ],
    };
    expect(errorsOf({ ...base, masks: { lens } })).toEqual([]);
    const line = { type: 'path', nodes: [{ at: [0.2, 0.5] }, { at: [0.8, 0.5] }] };
    expect(errorsOf({ ...base, masks: { line } })[0]).toMatchObject({
      path: 'masks.line.nodes',
      message: 'a path with only corner points needs at least 3 nodes',
    });
  });

  it('rejects unknown node fields with a suggestion', () => {
    const bad = {
      type: 'path',
      nodes: [{ at: [0.1, 0.1], handleOut: [0.2, 0.2] }, { at: [0.5, 0.5] }, { at: [0.1, 0.9] }],
    };
    const [issue] = errorsOf({ ...base, masks: { bad } });
    expect(issue).toMatchObject({ code: 'unknown_field', path: 'masks.bad.nodes[0]' });
  });

  it('works as an inline retouch region, kept inside the frame', () => {
    const region = {
      type: 'path',
      nodes: [{ at: [0.1, 0.1] }, { at: [0.3, 0.1], out: [0.35, 0.2] }, { at: [0.2, 0.3] }],
    };
    expect(errorsOf({ ...base, retouch: [{ id: 'r', op: 'inpaint', region }] })).toEqual([]);
    const outside = { ...region, nodes: [{ at: [-0.1, 0.1] }, ...region.nodes.slice(1)] };
    expect(
      errorsOf({ ...base, retouch: [{ id: 'r', op: 'inpaint', region: outside }] }).length,
    ).toBeGreaterThan(0);
  });

  it('is listed in the catalog and has its own schema slice', () => {
    expect(MASK_TYPES).toContain('path');
    expect(editFileJsonSchemaSlice('mask:path')?.title).toBe('PathMask');
  });

  it('warns when a path mask is in a look (it fits one image)', () => {
    const parsed = parseDocument({
      version: 1,
      kind: 'look',
      masks: { cut: curve },
      steps: [{ id: 'e', op: 'exposure', ev: 1, mask: 'cut' }],
    });
    expect(codes(checkSemantics(parsed.document!))).toEqual(['image_specific_in_look']);
  });

  it('explains a one-mask combine', () => {
    const [issue] = errorsOf({
      ...base,
      masks: { a: curve, b: { type: 'combine', op: 'add', masks: ['a'] } },
    });
    expect(issue?.hint).toContain('"invert": true');
  });
});
