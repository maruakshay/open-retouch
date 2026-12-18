import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { run } from '@openretouch/cli';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const example = (name: string) => path.join(repo, 'examples', name);

async function cli(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await run(args, {
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) as Record<string, unknown> };
}

describe('openretouch validate', () => {
  it('prints a JSON summary and exits 0 for a valid file', async () => {
    const r = await cli('validate', example('basic.json'));
    expect(r.code).toBe(0);
    const out = r.json();
    expect(out).toMatchObject({ ok: true, kind: 'edit', errors: [], warnings: [] });
    expect((out.summary as { steps: string[] }).steps).toContain('look:lut');
  });

  it('exits 1 with machine-readable errors for a broken file', async () => {
    const r = await cli('validate', example('broken.json'));
    expect(r.code).toBe(1);
    const out = r.json() as {
      ok: boolean;
      errors: { code: string; path: string; hint?: string }[];
    };
    expect(out.ok).toBe(false);
    expect(out.errors.find((e) => e.path === 'steps[0].op')?.hint).toContain('exposure');
  });

  it('validates several files at once', async () => {
    const r = await cli('validate', example('basic.json'), example('broken.json'));
    expect(r.code).toBe(1);
    const out = r.json() as { ok: boolean; results: { ok: boolean }[] };
    expect(out.ok).toBe(false);
    expect(out.results.map((x) => x.ok)).toEqual([true, false]);
  });

  it('--no-check-files skips file existence checks', async () => {
    const r = await cli('validate', '--no-check-files', example('broken.json'));
    const out = r.json() as { errors: { code: string }[] };
    expect(out.errors.some((e) => e.code === 'file_not_found')).toBe(false);
  });
});

describe('openretouch schema', () => {
  it('prints the JSON Schema', async () => {
    const r = await cli('schema');
    expect(r.code).toBe(0);
    expect(r.json()).toHaveProperty('$defs.ExposureStep');
  });
});

describe('usage errors', () => {
  it('returns exit 2 and JSON for unknown commands', async () => {
    const r = await cli('rendr');
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ ok: false, error: { code: 'usage' } });
  });

  it('returns exit 2 and JSON for missing arguments', async () => {
    const r = await cli('validate');
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ ok: false, error: { code: 'usage' } });
  });

  it('reports planned commands as not implemented', async () => {
    const r = await cli('inspect', 'examples/basic.json');
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ error: { code: 'not_implemented' } });
  });

  it('prints help and version with exit 0', async () => {
    expect((await cli('--help')).code).toBe(0);
    const v = await cli('--version');
    expect(v.code).toBe(0);
    expect(v.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('openretouch schema slices', () => {
  it('prints one op with only the definitions it needs', async () => {
    const r = await cli('schema', 'exposure');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ title: 'ExposureStep' });
    expect(r.stdout.length).toBeLessThan(5000);
  });

  it('lists every name with --list', async () => {
    const r = await cli('schema', '--list');
    expect(r.json()).toMatchObject({ retouch: ['heal', 'clone', 'inpaint', 'generative-fill'] });
  });

  it('suggests a name for typos', async () => {
    const r = await cli('schema', 'exposre');
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ error: { code: 'unknown_schema_name' } });
    expect(r.stdout).toContain('Did you mean \\"exposure\\"?');
  });
});

describe('openretouch migrate', () => {
  it('reports current files as unchanged', async () => {
    const r = await cli('migrate', example('basic.json'));
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, fromVersion: 1, toVersion: 1, changed: false });
  });

  it('rejects files from a newer schema', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-'));
    await writeFile(path.join(dir, 'new.json'), JSON.stringify({ version: 5, source: 'x.png' }));
    const r = await cli('migrate', path.join(dir, 'new.json'));
    expect(r.code).toBe(1);
    expect(r.json()).toMatchObject({ errors: [{ code: 'unsupported_version' }] });
  });
});

describe('openretouch validate --root', () => {
  it('blocks paths outside the root unless --allow-outside-root', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-'));
    await mkdir(path.join(dir, 'proj'));
    await writeFile(path.join(dir, 'secret.png'), 'x');
    const file = path.join(dir, 'proj', 'e.json');
    await writeFile(
      file,
      JSON.stringify({ version: 1, source: '../secret.png', exports: [{ format: 'png' }] }),
    );
    const blocked = await cli('validate', '--root', path.join(dir, 'proj'), file);
    expect(blocked.code).toBe(1);
    expect(blocked.json()).toMatchObject({ errors: [{ code: 'path_outside_root' }] });
    const allowed = await cli(
      'validate',
      '--root',
      path.join(dir, 'proj'),
      '--allow-outside-root',
      file,
    );
    expect(allowed.code).toBe(0);
  });
});

describe('openretouch render / export', () => {
  it('renders a proxy and prints one JSON document', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-cli-'));
    const out = path.join(dir, 'basic.jpg');
    const r = await cli(
      'render',
      example('basic.json'),
      '--proxy',
      '400',
      '--out',
      out,
      '--root',
      repo,
    );
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, width: 400, proxy: true, warnings: [] });
  });

  it('refuses a bad --proxy value with exit 2', async () => {
    const r = await cli('render', example('basic.json'), '--proxy', 'big', '--root', repo);
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ ok: false, error: { code: 'usage' } });
  });

  it('does not render an invalid file', async () => {
    const r = await cli('render', example('broken.json'), '--root', repo);
    expect(r.code).toBe(1);
    expect(r.json()).toMatchObject({ ok: false });
  });

  it('exports one format/preset from flags', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openretouch-cli-'));
    const r = await cli(
      'export',
      example('basic.json'),
      '--format',
      'webp',
      '--preset',
      'web-2000',
      '--out',
      dir,
      '--root',
      repo,
    );
    expect(r.code).toBe(0);
    const files = (r.json() as { files: { file: string; format: string }[] }).files;
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ format: 'webp' });
  });
});
