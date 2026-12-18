import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkSemantics,
  didYouMean,
  editFileJsonSchema,
  formatPath,
  mergeDocuments,
  parseDocument,
  type EditDocument,
  type Issue,
} from '@openretouch/schema';
import { loadEditFile, sha256File } from '@openretouch/schema/node';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const example = (name: string) => path.join(repo, 'examples', name);

const codes = (issues: Issue[]) => issues.map((i) => i.code);
const base = { version: 1, source: 'x.jpg' };

function errorsOf(raw: unknown): Issue[] {
  const parsed = parseDocument(raw);
  if (!parsed.document) return parsed.issues;
  return checkSemantics(parsed.document).filter((i) => i.severity === 'error');
}

function warningsOf(raw: unknown): Issue[] {
  const parsed = parseDocument(raw);
  expect(parsed.issues).toEqual([]);
  return checkSemantics(parsed.document!).filter((i) => i.severity === 'warning');
}

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'openretouch-'));
}

describe('examples', () => {
  it.each(['basic.json', 'with-look.json', 'looks/warm-film.json', 'retouch.json', 'layers.json'])(
    '%s is valid with no warnings',
    async (name) => {
      const r = await loadEditFile(example(name));
      expect(r.errors).toEqual([]);
      expect(r.warnings).toEqual([]);
      expect(r.ok).toBe(true);
    },
  );

  it('broken.json reports every planted problem in one round', async () => {
    const r = await loadEditFile(example('broken.json'));
    expect(r.ok).toBe(false);
    const byPath = Object.fromEntries(r.errors.map((e) => [e.path, e]));
    expect(byPath['steps[0].op']?.hint).toContain('Did you mean "exposure"?');
    expect(byPath['masks.subject.type']?.hint).toContain('Did you mean "ai-subject"?');
    expect(byPath['masks.sky']?.hint).toContain('"feather" belongs inside "refine"');
    expect(byPath['steps[1].ev']?.message).toBe('must be <= 5 (got 9)');
    expect(byPath['steps[1].id']?.code).toBe('duplicate_id');
    expect(byPath['steps[1].mask']?.hint).toContain('Did you mean "sky"?');
    expect(byPath['steps[2].rgb']?.message).toContain('strictly increasing');
    expect(byPath['steps[3].file']?.message).toContain('.cube');
    expect(byPath['steps[3].id']?.code).toBe('schema');
    expect(byPath['exports[0].quality']?.message).toContain('only to jpg');
    expect(byPath['source']?.code).toBe('file_not_found');
    expect(byPath['steps[4].op']).toMatchObject({ code: 'wrong_list', stepId: 'remove-bin' });
    expect(byPath['steps[1].mask']?.stepId).toBe('lift');
    expect(byPath['masks.sky']?.maskName).toBe('sky');
    expect(r.errors).toHaveLength(12);
  });
});

describe('schema', () => {
  it('accepts a minimal edit', () => {
    expect(errorsOf(base)).toEqual([]);
  });

  it('requires version 1 and a source for edits', () => {
    expect(codes(errorsOf({ source: 'x.jpg' }))).toContain('schema');
    expect(errorsOf({ version: 2, source: 'x.jpg' })[0]?.path).toBe('version');
    expect(errorsOf({ version: 1 })[0]?.path).toBe('source');
  });

  it('rejects non-objects and unknown kinds', () => {
    expect(codes(errorsOf([]))).toEqual(['not_an_object']);
    expect(codes(errorsOf({ ...base, kind: 'preset' }))).toEqual(['unknown_kind']);
  });

  it('suggests the right field for typos inside a step', () => {
    const [issue] = errorsOf({ ...base, steps: [{ id: 'a', op: 'exposure', evv: 0.3 }] }).filter(
      (i) => i.code === 'unknown_field',
    );
    expect(issue?.path).toBe('steps[0]');
    expect(issue?.hint).toContain('Did you mean "ev"?');
  });

  it('suggests the right top-level field', () => {
    const [issue] = errorsOf({ ...base, stepz: [] });
    expect(issue?.code).toBe('unknown_field');
    expect(issue?.hint).toContain('Did you mean "steps"?');
  });

  it('tells looks not to have a source', () => {
    const [issue] = errorsOf({ version: 1, kind: 'look', source: 'x.jpg' });
    expect(issue?.hint).toContain('Looks have no "source"');
  });

  it('validates boxes, curves, crops and levels', () => {
    const step = (s: object) => errorsOf({ ...base, steps: [{ id: 's', ...s }] });
    expect(step({ op: 'curves' })[0]?.message).toContain('at least one');
    expect(step({ op: 'curves', rgb: [[0.5, 0.5]] })[0]?.path).toBe('steps[0].rgb');
    expect(step({ op: 'white-balance', neutral: [0.5, 0.5, 0.2, 0.9] })[0]?.message).toContain(
      'x0 < x1',
    );
    expect(step({ op: 'levels', inputBlack: 0.8, inputWhite: 0.2 })[0]?.path).toBe(
      'steps[0].inputBlack',
    );
    expect(errorsOf({ ...base, geometry: { crop: {} } })[0]?.message).toContain('crop needs');
    expect(errorsOf({ ...base, geometry: { crop: { aspect: '4x5' } } })[0]?.path).toBe(
      'geometry.crop.aspect',
    );
    expect(errorsOf({ ...base, geometry: { rotate: 45 } })[0]?.path).toBe('geometry.rotate');
  });

  it('enforces export format rules', () => {
    const exp = (e: object) => errorsOf({ ...base, exports: [e] }).map((i) => i.path);
    expect(exp({ format: 'png', quality: 80 })).toEqual(['exports[0].quality']);
    expect(exp({ format: 'jpg', bitDepth: 16 })).toEqual(['exports[0].bitDepth']);
    expect(exp({ format: 'jpg', layered: true })).toEqual(['exports[0].layered']);
    expect(exp({ format: 'gif' })).toEqual(['exports[0].format']);
    expect(exp({ format: 'tiff', bitDepth: 16, preset: 'print-300dpi' })).toEqual([]);
    expect(exp({ format: 'psd', layered: true, bitDepth: 16 })).toEqual([]);
  });

  it('accepts every mask type and region form', () => {
    const raw = {
      ...base,
      masks: {
        lin: { type: 'linear-gradient', from: [0, 0], to: [0, 1] },
        rad: { type: 'radial', center: [0.5, 0.5], radius: 0.3, aspect: 1.5, rotation: 20 },
        poly: {
          type: 'polygon',
          points: [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
        },
        brush: { type: 'brush', strokes: [{ points: [[0.2, 0.2]], size: 0.02 }] },
        lum: { type: 'luminance-range', range: [0.6, 1] },
        col: { type: 'color-range', color: '#3a7bd5', tolerance: 20 },
        subj: { type: 'ai-subject', refine: { feather: 0.002, smooth: 0.5 } },
        seg: {
          type: 'ai-segment',
          prompt: { box: [0, 0, 1, 0.4], points: [{ at: [0.5, 0.2], label: 'include' }] },
        },
        both: { type: 'combine', op: 'subtract', masks: ['subj', 'seg'], invert: true },
      },
      steps: ['lin', 'rad', 'poly', 'brush', 'lum', 'col', 'both'].map((m, i) => ({
        id: `s${i}`,
        op: 'exposure',
        ev: 0.1,
        mask: m,
      })),
    };
    const withRetouch = {
      ...raw,
      retouch: [
        { id: 'heal', op: 'heal', region: { type: 'box', box: [0.1, 0.1, 0.2, 0.2] } },
        { id: 'rm', op: 'inpaint', region: 'poly' },
      ],
    };
    expect(errorsOf(withRetouch)).toEqual([]);
  });
});

describe('semantics', () => {
  it('reports unknown masks with suggestions, including regions and combine refs', () => {
    const issues = errorsOf({
      ...base,
      masks: {
        subject: { type: 'ai-subject' },
        mix: { type: 'combine', op: 'add', masks: ['subject', 'sbject'] },
      },
      retouch: [{ id: 'b', op: 'inpaint', region: 'mixx' }],
      steps: [{ id: 'a', op: 'exposure', ev: 0.2, mask: 'subjet' }],
    });
    expect(issues.map((i) => i.path)).toEqual([
      'masks.mix.masks[1]',
      'retouch[0].region',
      'steps[0].mask',
    ]);
    expect(issues.every((i) => i.code === 'unknown_mask')).toBe(true);
    expect(issues[2]?.hint).toContain('Did you mean "subject"?');
    expect(issues.map((i) => i.stepId ?? i.maskName)).toEqual(['mix', 'b', 'a']);
  });

  it('detects duplicate ids and combine cycles', () => {
    expect(
      codes(
        errorsOf({
          ...base,
          steps: [
            { id: 'a', op: 'exposure', ev: 1 },
            { id: 'a', op: 'contrast', amount: 5 },
          ],
        }),
      ),
    ).toEqual(['duplicate_id']);
    const cyc = errorsOf({
      ...base,
      masks: {
        a: { type: 'combine', op: 'add', masks: ['b', 'c'] },
        b: { type: 'combine', op: 'add', masks: ['a', 'c'] },
        c: { type: 'radial', center: [0.5, 0.5], radius: 0.2 },
      },
      steps: [{ id: 's', op: 'exposure', ev: 1, mask: 'a' }],
    });
    expect(codes(cyc)).toEqual(['mask_cycle']);
    expect(cyc[0]?.message).toContain('a → b → a');
  });

  it('warns about no-op, disabled and unused things', () => {
    const w = warningsOf({
      ...base,
      masks: { unused: { type: 'radial', center: [0.5, 0.5], radius: 0.2 } },
      steps: [
        { id: 'a', op: 'exposure', ev: 0 },
        { id: 'b', op: 'contrast', amount: 10, opacity: 0 },
        { id: 'c', op: 'vibrance', enabled: false },
        { id: 'd', op: 'hsl', ranges: { red: {} } },
      ],
    });
    expect(codes(w).sort()).toEqual(
      [
        'disabled_step',
        'no_effect',
        'no_effect',
        'no_effect',
        'no_effect',
        'no_exports',
        'unused_mask',
      ].sort(),
    );
  });

  it('warns about image-specific masks in looks', () => {
    const w = warningsOf({
      version: 1,
      kind: 'look',
      masks: {
        p: {
          type: 'polygon',
          points: [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
        },
      },
      steps: [{ id: 'a', op: 'exposure', ev: 0.2, mask: 'p' }],
    });
    expect(codes(w)).toEqual(['image_specific_in_look']);
  });
});

describe('mergeDocuments', () => {
  it('replaces steps by id in place, appends new ones, merges masks, inherits exports', () => {
    const look: EditDocument = {
      version: 1,
      kind: 'look',
      masks: { a: { type: 'radial', center: [0.5, 0.5], radius: 0.1 } },
      steps: [
        { id: 'one', op: 'exposure', ev: 0.1 },
        { id: 'two', op: 'contrast', amount: 10 },
        { id: 'three', op: 'vibrance', vibrance: 10 },
      ],
      exports: [{ format: 'jpg' }],
    };
    const edit: EditDocument = {
      version: 1,
      source: 'x.jpg',
      extends: 'look.json',
      masks: { b: { type: 'radial', center: [0.2, 0.2], radius: 0.1 } },
      steps: [
        { id: 'new', op: 'exposure', ev: 0.5 },
        { id: 'two', op: 'contrast', amount: 30 },
      ],
    };
    const merged = mergeDocuments(look, edit);
    expect(merged.steps?.map((s) => s.id)).toEqual(['one', 'two', 'three', 'new']);
    expect(merged.steps?.[1]).toMatchObject({ amount: 30 });
    expect(Object.keys(merged.masks ?? {})).toEqual(['a', 'b']);
    expect(merged.exports).toEqual([{ format: 'jpg' }]);
    expect(merged.extends).toBeUndefined();
    expect('source' in merged && merged.source).toBe('x.jpg');
  });
});

describe('loadEditFile', () => {
  it('rebases LUT paths from extended files to the root file', async () => {
    const r = await loadEditFile(example('with-look.json'));
    const luts = r.document?.steps?.filter((s) => s.op === 'lut').map((s) => s.file);
    expect(luts).toEqual(['luts/warm-film.cube']);
    expect(r.chain.map((f) => path.relative(repo, f).split(path.sep).join('/'))).toEqual([
      'examples/with-look.json',
      'examples/looks/warm-film.json',
    ]);

    const dir = await tempDir();
    await mkdir(path.join(dir, 'looks', 'luts'), { recursive: true });
    await writeFile(path.join(dir, 'looks', 'luts', 'a.cube'), 'LUT_3D_SIZE 2\n');
    await writeFile(path.join(dir, 'img.png'), 'x');
    await writeFile(
      path.join(dir, 'looks', 'look.json'),
      JSON.stringify({
        version: 1,
        kind: 'look',
        steps: [{ id: 'l', op: 'lut', file: 'luts/a.cube' }],
      }),
    );
    await writeFile(
      path.join(dir, 'edit.json'),
      JSON.stringify({
        version: 1,
        source: 'img.png',
        extends: 'looks/look.json',
        exports: [{ format: 'png' }],
      }),
    );
    const r2 = await loadEditFile(path.join(dir, 'edit.json'));
    expect(r2.errors).toEqual([]);
    expect(r2.document?.steps?.[0]).toMatchObject({ file: 'looks/luts/a.cube' });
  });

  it('reports extends cycles, missing extended files, and errors inside extended files', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'img.png'), 'x');
    await writeFile(
      path.join(dir, 'a.json'),
      JSON.stringify({ ...base, source: 'img.png', extends: 'b.json' }),
    );
    await writeFile(
      path.join(dir, 'b.json'),
      JSON.stringify({ version: 1, kind: 'look', extends: 'a.json' }),
    );
    expect(codes((await loadEditFile(path.join(dir, 'a.json'))).errors)).toEqual(['extends_cycle']);

    await writeFile(
      path.join(dir, 'c.json'),
      JSON.stringify({ ...base, source: 'img.png', extends: 'nope.json' }),
    );
    expect(codes((await loadEditFile(path.join(dir, 'c.json'))).errors)).toEqual([
      'file_not_found',
    ]);

    await writeFile(
      path.join(dir, 'd.json'),
      JSON.stringify({ ...base, source: 'img.png', extends: 'e.json' }),
    );
    await writeFile(
      path.join(dir, 'e.json'),
      JSON.stringify({ version: 1, kind: 'look', steps: [{ id: 'x', op: 'blur' }] }),
    );
    const [issue] = (await loadEditFile(path.join(dir, 'd.json'))).errors;
    expect(issue?.code).toBe('unknown_op');
    expect(issue?.file).toMatch(/e\.json$/);
  });

  it('reports invalid JSON with guidance', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'bad.json'), '{ "version": 1, }');
    const [issue] = (await loadEditFile(path.join(dir, 'bad.json'))).errors;
    expect(issue?.code).toBe('invalid_json');
    expect(issue?.hint).toContain('trailing commas');
  });

  it('checks the source hash and missing LUTs; --no-check-files skips them', async () => {
    const dir = await tempDir();
    const img = path.join(dir, 'img.png');
    await writeFile(img, 'pixels');
    const hash = await sha256File(img);
    const doc = { ...base, source: 'img.png', sourceHash: hash, exports: [{ format: 'png' }] };
    await writeFile(path.join(dir, 'ok.json'), JSON.stringify(doc));
    expect((await loadEditFile(path.join(dir, 'ok.json'))).warnings).toEqual([]);

    await writeFile(img, 'changed');
    const changed = await loadEditFile(path.join(dir, 'ok.json'));
    expect(changed.ok).toBe(true);
    expect(codes(changed.warnings)).toEqual(['source_hash_mismatch']);

    await writeFile(
      path.join(dir, 'lut.json'),
      JSON.stringify({
        ...doc,
        sourceHash: undefined,
        steps: [{ id: 'l', op: 'lut', file: 'none.cube' }],
      }),
    );
    expect(codes((await loadEditFile(path.join(dir, 'lut.json'))).errors)).toEqual([
      'file_not_found',
    ]);
    expect((await loadEditFile(path.join(dir, 'lut.json'), { checkFiles: false })).ok).toBe(true);
  });
});

describe('JSON Schema', () => {
  it('committed edit.v1.schema.json is up to date (run `pnpm schema:gen` if this fails)', async () => {
    const committed = JSON.parse(
      await readFile(path.join(repo, 'packages/schema/edit.v1.schema.json'), 'utf8'),
    ) as unknown;
    expect(committed).toEqual(editFileJsonSchema());
  });

  it('uses named $defs with no dangling references', () => {
    const schema = editFileJsonSchema();
    const defs = schema.$defs as Record<string, unknown>;
    for (const name of ['Step', 'Mask', 'ExposureStep', 'RadialMask', 'NPoint', 'StepId']) {
      expect(defs).toHaveProperty(name);
    }
    const refs = [...JSON.stringify(schema).matchAll(/#\/\$defs\/(\w+)/g)].map((m) => m[1]!);
    expect(refs.filter((r) => !(r in defs))).toEqual([]);
  });
});

describe('helpers', () => {
  it('formats paths', () => {
    expect(formatPath(['steps', 2, 'ev'])).toBe('steps[2].ev');
    expect(formatPath(['masks', 'sky', 'refine'])).toBe('masks.sky.refine');
    expect(formatPath(['masks', 'my sky'])).toBe('masks["my sky"]');
  });

  it('suggests close matches only', () => {
    expect(didYouMean('exposre', ['exposure', 'contrast'])).toBe('exposure');
    expect(didYouMean('zzzzzz', ['exposure', 'contrast'])).toBeUndefined();
  });
});
