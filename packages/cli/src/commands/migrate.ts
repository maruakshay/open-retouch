import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { migrate } from '@openretouch/schema';
import { EXIT, printJson, type CliIO } from '../io.js';

const rel = (p: string) => path.relative(process.cwd(), p).split(path.sep).join('/') || '.';

/** Upgrade an edit/look file to the current schema version, printing it or writing it back. */
export async function migrateCommand(
  file: string,
  options: { write?: boolean },
  io: CliIO,
): Promise<number> {
  const abs = path.resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(abs, 'utf8'));
  } catch (e) {
    printJson(io, {
      ok: false,
      file: rel(abs),
      error: { code: 'invalid_json', message: (e as Error).message },
    });
    return EXIT.invalid;
  }
  const result = migrate(raw);
  if (result.issues.length) {
    printJson(io, { ok: false, file: rel(abs), errors: result.issues });
    return EXIT.invalid;
  }
  const changed = result.applied.length > 0;
  if (changed && options.write)
    await writeFile(abs, `${JSON.stringify(result.document, null, 2)}\n`);
  printJson(io, {
    ok: true,
    file: rel(abs),
    fromVersion: result.fromVersion,
    toVersion: result.toVersion,
    applied: result.applied,
    changed,
    ...(changed && options.write ? { wrote: rel(abs) } : {}),
    ...(changed && !options.write ? { document: result.document } : {}),
  });
  return EXIT.ok;
}
