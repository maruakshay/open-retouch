import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Issue } from './issues.js';
import { mergeDocuments } from './merge.js';
import { migrate } from './migrate.js';
import type { EditDocument } from './schema.js';
import { checkSemantics, parseDocument } from './validate.js';
import { fileReferences } from './refs.js';

export interface LoadOptions {
  /** Check that source, LUT and extended files exist, and verify sourceHash. Default true. */
  checkFiles?: boolean;
  /**
   * Project root. Every file an edit references (source, extends, LUTs) must resolve inside it,
   * so a shared or downloaded edit file cannot read arbitrary files. Default: the current
   * directory, or the edit file's own directory when the file is outside the current directory.
   */
  root?: string;
  /** Disable the project-root check (only for edit files you trust). Default false. */
  allowOutsideRoot?: boolean;
}

export interface LoadResult {
  ok: boolean;
  /** Absolute path of the file that was loaded. */
  file: string;
  /** Absolute project root used for the path policy. */
  root: string;
  kind?: 'edit' | 'look';
  /**
   * The resolved document: migrated to the current version, `extends` merged in and removed,
   * and every LUT path rewritten relative to the directory of `file`.
   */
  document?: EditDocument;
  /** Absolute path of the source image, for edit files. */
  sourcePath?: string;
  /** Files read, root first, then each extended file. */
  chain: string[];
  /** Migrations applied in memory to the root file (empty when it is already current). */
  migrations: string[];
  errors: Issue[];
  warnings: Issue[];
}

const toPosix = (p: string) => p.split(path.sep).join('/');

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest('hex')}`;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Containment check that also resolves symlinks, so a link cannot point out of the root. */
async function insideRoot(root: string, target: string): Promise<boolean> {
  if (!isInside(root, target)) return false;
  try {
    return isInside(await realpath(root), await realpath(target));
  } catch {
    return true; // target does not exist yet: the lexical check is all we can do
  }
}

/** Rewrite every referenced file declared in `fromDir` so it is relative to `toDir`. */
function rebasePaths<T extends EditDocument>(doc: T, fromDir: string, toDir: string): T {
  if (fromDir === toDir) return doc;
  const copy = structuredClone(doc);
  for (const ref of fileReferences(copy))
    ref.set(toPosix(path.relative(toDir, path.resolve(fromDir, ref.file))));
  return copy;
}

/**
 * Load, validate and resolve an edit or look file: parses JSON, migrates old versions, applies
 * the schema, enforces the project-root path policy, follows `extends`, runs cross-reference
 * checks, and (optionally) checks referenced files.
 */
export async function loadEditFile(file: string, options: LoadOptions = {}): Promise<LoadResult> {
  const checkFiles = options.checkFiles ?? true;
  const rootFile = path.resolve(file);
  const rootDir = path.dirname(rootFile);
  const cwd = process.cwd();
  const projectRoot = path.resolve(options.root ?? (isInside(cwd, rootFile) ? cwd : rootDir));
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const chain: string[] = [];
  const migrations: string[] = [];
  const result = (): LoadResult => ({
    ok: errors.length === 0,
    file: rootFile,
    root: projectRoot,
    chain,
    migrations,
    errors,
    warnings,
  });
  const rel = (p: string) => toPosix(path.relative(cwd, p)) || '.';

  /** Returns an issue when `target` escapes the project root (and the policy is on). */
  const outsideRoot = async (
    target: string,
    issuePath: string,
    what: string,
  ): Promise<Issue | undefined> => {
    if (options.allowOutsideRoot || (await insideRoot(projectRoot, target))) return undefined;
    return {
      severity: 'error',
      code: 'path_outside_root',
      path: issuePath,
      message: `${what} resolves outside the project root: ${rel(target)}`,
      hint: `Keep referenced files inside ${rel(projectRoot)} (set with --root), or pass --allow-outside-root if you trust this edit file.`,
    };
  };

  const missingSource = (sourcePath: string): Issue => ({
    severity: 'error',
    code: 'file_not_found',
    path: 'source',
    message: `source image not found: ${rel(sourcePath)}`,
    hint: '"source" is relative to the edit file.',
  });

  const checkSource = async (source: string, verifyHash?: string) => {
    const sourcePath = path.resolve(rootDir, source);
    const escape = await outsideRoot(sourcePath, 'source', '"source"');
    if (escape) {
      errors.push(escape);
      return sourcePath;
    }
    if (!checkFiles) return sourcePath;
    if (!(await exists(sourcePath))) {
      errors.push(missingSource(sourcePath));
    } else if (verifyHash) {
      const actual = await sha256File(sourcePath);
      if (actual !== verifyHash) {
        warnings.push({
          severity: 'warning',
          code: 'source_hash_mismatch',
          path: 'sourceHash',
          message: 'the source image changed since this edit was written',
          hint: `Check masks and regions still line up, then set "sourceHash" to "${actual}".`,
        });
      }
    }
    return sourcePath;
  };

  const readOne = async (abs: string, fromFile?: string): Promise<EditDocument | undefined> => {
    const fromTag = fromFile && fromFile !== rootFile ? { file: rel(fromFile) } : {};
    const tag = (i: Issue): Issue => (abs === rootFile ? i : { ...i, file: rel(abs) });
    if (chain.includes(abs)) {
      errors.push({
        severity: 'error',
        code: 'extends_cycle',
        path: 'extends',
        message: `"extends" forms a cycle: ${[...chain, abs].map(rel).join(' → ')}`,
        ...fromTag,
      });
      return undefined;
    }
    if (abs !== rootFile) {
      const escape = await outsideRoot(abs, 'extends', '"extends"');
      if (escape) {
        errors.push({ ...escape, ...fromTag });
        return undefined;
      }
    }
    chain.push(abs);
    let text: string;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      errors.push({
        severity: 'error',
        code: 'file_not_found',
        path: abs === rootFile ? '' : 'extends',
        message: `cannot read ${rel(abs)}`,
        hint:
          abs === rootFile
            ? 'Check the path.'
            : 'Fix the "extends" path; it is relative to the file that declares it.',
        ...fromTag,
      });
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      errors.push(
        tag({
          severity: 'error',
          code: 'invalid_json',
          path: '',
          message: `invalid JSON: ${(e as Error).message}`,
          hint: 'Edit files are strict JSON: no comments, no trailing commas, double-quoted keys.',
        }),
      );
      return undefined;
    }

    const migrated = migrate(raw);
    for (const i of migrated.issues) errors.push(tag(i));
    if (migrated.issues.length) return undefined;
    if (migrated.applied.length) {
      if (abs === rootFile) migrations.push(...migrated.applied);
      warnings.push(
        tag({
          severity: 'warning',
          code: 'outdated_version',
          path: 'version',
          message: `upgraded in memory from schema v${migrated.fromVersion} to v${migrated.toVersion}`,
          hint: `Run \`openretouch migrate --write ${rel(abs)}\` to update the file.`,
        }),
      );
    }

    const parsed = parseDocument(migrated.document);
    for (const i of parsed.issues) errors.push(tag(i));
    if (!parsed.document) {
      // Still report source problems in the same round, so agents can fix everything at once.
      const source = (migrated.document as { source?: unknown } | null)?.source;
      if (abs === rootFile && typeof source === 'string') await checkSource(source);
      return undefined;
    }
    let doc = rebasePaths(parsed.document, path.dirname(abs), rootDir);
    if (doc.extends) {
      const parentAbs = path.resolve(path.dirname(abs), doc.extends);
      const parent = await readOne(parentAbs, abs);
      if (!parent) return undefined;
      doc = mergeDocuments(parent, doc);
    }
    return doc;
  };

  const doc = await readOne(rootFile);
  if (!doc) return result();

  for (const issue of checkSemantics(doc))
    (issue.severity === 'error' ? errors : warnings).push(issue);

  const out = result();
  out.document = doc;
  out.kind = doc.kind === 'look' ? 'look' : 'edit';
  if (doc.kind !== 'look') out.sourcePath = await checkSource(doc.source, doc.sourceHash);

  for (const ref of fileReferences(doc)) {
    const abs = path.resolve(rootDir, ref.file);
    const ids = {
      ...(ref.stepId ? { stepId: ref.stepId } : {}),
      ...(ref.layerId ? { layerId: ref.layerId } : {}),
    };
    const escape = await outsideRoot(abs, ref.path, ref.what);
    if (escape) {
      errors.push({ ...escape, ...ids });
    } else if (checkFiles && !(await exists(abs))) {
      errors.push({
        severity: 'error',
        code: 'file_not_found',
        path: ref.path,
        ...ids,
        message: `${ref.what} not found: ${rel(abs)}`,
        hint: 'Paths are relative to the file that declares them.',
      });
    }
  }
  out.ok = errors.length === 0;
  return out;
}
