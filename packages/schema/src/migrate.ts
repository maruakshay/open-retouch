import type { Issue } from './issues.js';
import { SCHEMA_VERSION } from './schema.js';

type Raw = Record<string, unknown>;

/**
 * One schema upgrade step. `up` receives a deep copy of a document at version `from` and returns
 * it at version `from + 1`. It must be pure and must not drop information silently.
 */
export interface Migration {
  from: number;
  description: string;
  up: (doc: Raw) => Raw;
}

/**
 * Registered migrations, oldest first. Version 1 is the first released schema, so the list is
 * empty. When version 2 ships, add `{ from: 1, description, up }` here and bump SCHEMA_VERSION.
 */
export const MIGRATIONS: readonly Migration[] = [];

export interface MigrateResult {
  /** The upgraded document (a copy), or the input unchanged when no migration applied. */
  document: unknown;
  /** Version found in the input, when it was a number. */
  fromVersion?: number;
  toVersion: number;
  /** Descriptions of the migrations that ran, in order. */
  applied: string[];
  issues: Issue[];
}

/**
 * Upgrade an edit/look document to the current schema version. Runs before schema validation.
 * Documents without a numeric `version` are returned unchanged (the schema reports that error).
 */
export function migrate(
  raw: unknown,
  migrations: readonly Migration[] = MIGRATIONS,
  target: number = SCHEMA_VERSION,
): MigrateResult {
  const result: MigrateResult = { document: raw, toVersion: target, applied: [], issues: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return result;
  const version = (raw as Raw).version;
  if (typeof version !== 'number' || !Number.isInteger(version)) return result;
  result.fromVersion = version;

  if (version > target) {
    result.issues.push({
      severity: 'error',
      code: 'unsupported_version',
      path: 'version',
      message: `this file uses schema version ${version}, newer than this openretouch (${target})`,
      hint: 'Upgrade openretouch to read it.',
    });
    return result;
  }

  let doc = raw as Raw;
  let current = version;
  while (current < target) {
    const step = migrations.find((m) => m.from === current);
    if (!step) {
      result.issues.push({
        severity: 'error',
        code: 'unsupported_version',
        path: 'version',
        message: `no migration from schema version ${current} to ${target}`,
        hint: `Rewrite the file for version ${target}; see docs/edit-file.md.`,
      });
      return result;
    }
    if (doc === raw) doc = structuredClone(raw as Raw);
    doc = { ...step.up(doc), version: current + 1 };
    result.applied.push(`v${current} → v${current + 1}: ${step.description}`);
    current += 1;
  }
  result.document = doc;
  return result;
}
