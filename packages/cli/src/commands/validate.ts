import path from 'node:path';
import type { Layer } from '@openretouch/schema';
import { loadEditFile, type LoadResult } from '@openretouch/schema/node';
import { EXIT, printJson, type CliIO } from '../io.js';

export interface ValidateOptions {
  checkFiles: boolean;
  root?: string;
  allowOutsideRoot?: boolean;
}

/** `id:type`, with a group's children nested as `group(child, child)`. */
const layerSummary = (layers: readonly Layer[] = []): string[] =>
  layers.map((l) =>
    l.type === 'group'
      ? `${l.id}:group(${layerSummary(l.layers).join(', ')})`
      : `${l.id}:${l.type}`,
  );

const rel = (p: string) => path.relative(process.cwd(), p).split(path.sep).join('/') || '.';

export function summarize(r: LoadResult) {
  const doc = r.document;
  return {
    ok: r.ok,
    file: rel(r.file),
    ...(r.kind ? { kind: r.kind } : {}),
    ...(r.sourcePath ? { source: rel(r.sourcePath) } : {}),
    ...(r.migrations.length ? { migrations: r.migrations } : {}),
    ...(doc
      ? {
          summary: {
            masks: Object.keys(doc.masks ?? {}),
            retouch: (doc.retouch ?? []).map((s) => `${s.id}:${s.op}`),
            steps: (doc.steps ?? []).map((s) => `${s.id}:${s.op}`),
            ...(doc.layers?.length ? { layers: layerSummary(doc.layers) } : {}),
            exports: (doc.exports ?? []).map((e) =>
              e.preset ? `${e.format}:${e.preset}` : e.format,
            ),
            ...(r.chain.length > 1 ? { extends: r.chain.slice(1).map(rel) } : {}),
          },
        }
      : {}),
    errors: r.errors,
    warnings: r.warnings,
  };
}

export async function validateCommand(
  files: string[],
  options: ValidateOptions,
  io: CliIO,
): Promise<number> {
  const results = await Promise.all(
    files.map((f) =>
      loadEditFile(f, {
        checkFiles: options.checkFiles,
        ...(options.root ? { root: options.root } : {}),
        ...(options.allowOutsideRoot ? { allowOutsideRoot: true } : {}),
      }),
    ),
  );
  const summaries = results.map(summarize);
  if (summaries.length === 1) printJson(io, summaries[0]);
  else printJson(io, { ok: summaries.every((s) => s.ok), results: summaries });
  return results.every((r) => r.ok) ? EXIT.ok : EXIT.invalid;
}
