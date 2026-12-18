import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  editFileJsonSchema,
  editFileJsonSchemaSlice,
  schemaCatalog,
  sliceNames,
  suggestion,
} from '@openretouch/schema';
import { EXIT, printJson, type CliIO } from '../io.js';

export interface SchemaOptions {
  out?: string;
  list?: boolean;
}

export async function schemaCommand(
  name: string | undefined,
  options: SchemaOptions,
  io: CliIO,
): Promise<number> {
  if (options.list) {
    printJson(io, schemaCatalog());
    return EXIT.ok;
  }
  let schema: Record<string, unknown> | undefined = editFileJsonSchema();
  if (name) {
    schema = editFileJsonSchemaSlice(name);
    if (!schema) {
      const names = Object.keys(sliceNames());
      printJson(io, {
        ok: false,
        error: {
          code: 'unknown_schema_name',
          message: `no op, mask type or definition named "${name}"`,
          hint: `${suggestion(name, names)}Run \`openretouch schema --list\` to see every name.`,
        },
      });
      return EXIT.usage;
    }
  }
  if (!options.out) {
    printJson(io, schema);
    return EXIT.ok;
  }
  const out = path.resolve(options.out);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(schema, null, 2)}\n`);
  printJson(io, { ok: true, wrote: path.relative(process.cwd(), out).split(path.sep).join('/') });
  return EXIT.ok;
}
