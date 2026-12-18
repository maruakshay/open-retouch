import { z } from 'zod';
import {
  BLEND_MODES,
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  EditDocument,
  HSL_RANGES,
  MASK_TYPES,
  OUTPUT_MEDIA,
  RETOUCH_OPS,
  SCHEMA_VERSION,
  STEP_OPS,
  pascal,
} from './schema.js';

export const JSON_SCHEMA_ID = `https://openretouch.dev/schema/edit.v${SCHEMA_VERSION}.json`;

type JsonObject = Record<string, unknown>;

/**
 * JSON Schema (draft 2020-12) for edit and look files, for editor autocompletion.
 * It cannot express cross-field rules (curve ordering, mask references, …) and reports unions
 * poorly: agents should always use `openretouch validate` for errors.
 */
export function editFileJsonSchema(): JsonObject {
  const schema = z.toJSONSchema(EditDocument, {
    target: 'draft-2020-12',
    io: 'input',
    unrepresentable: 'any',
  }) as JsonObject;
  return {
    $schema: schema.$schema,
    $id: JSON_SCHEMA_ID,
    title: `openretouch edit file v${SCHEMA_VERSION}`,
    description:
      'Declarative, non-destructive photo edit. Coordinates are normalized 0–1 relative to the source image; lengths are fractions of its long edge. Use `openretouch validate` for errors: this schema cannot express cross-field rules.',
    ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== '$schema')),
  };
}

/** Everything an agent needs to know exists, without reading the full schema. */
export function schemaCatalog() {
  return {
    version: SCHEMA_VERSION,
    steps: STEP_OPS,
    retouch: RETOUCH_OPS,
    masks: MASK_TYPES,
    blendModes: BLEND_MODES,
    hslRanges: HSL_RANGES,
    exportFormats: EXPORT_FORMATS,
    exportPresets: Object.fromEntries(
      Object.entries(EXPORT_PRESETS).map(([k, v]) => [k, v.description]),
    ),
    outputSharpening: OUTPUT_MEDIA,
    hint: 'Run `openretouch schema <name>` for one op, mask type or definition, e.g. `openretouch schema exposure`.',
  };
}

/** Names accepted by `editFileJsonSchemaSlice`, mapped to their `$defs` key. */
export function sliceNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const op of STEP_OPS) names[op] = `${pascal(op)}Step`;
  for (const op of RETOUCH_OPS) names[`retouch:${op}`] = `${pascal(op)}Retouch`;
  for (const type of MASK_TYPES) names[`mask:${type}`] = `${pascal(type)}Mask`;
  for (const def of ['geometry', 'export', 'region']) names[def] = pascal(def);
  return names;
}

/**
 * A small, self-contained JSON Schema for one step op, retouch op (`retouch:heal`), mask type
 * (`mask:radial`), or definition (`geometry`, `export`, `region`, or any `$defs` key).
 * Returns undefined for unknown names.
 */
export function editFileJsonSchemaSlice(name: string): JsonObject | undefined {
  const full = editFileJsonSchema();
  const defs = full.$defs as Record<string, JsonObject>;
  const names = sliceNames();
  // Unambiguous shortcuts: "heal" → retouch:heal, "radial" → mask:radial.
  const key =
    names[name] ??
    names[`retouch:${name}`] ??
    names[`mask:${name}`] ??
    (name in defs ? name : undefined);
  if (!key || !defs[key]) return undefined;

  const needed = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      const ref = (node as JsonObject).$ref;
      if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
        const dep = ref.slice('#/$defs/'.length);
        if (!needed.has(dep)) {
          needed.add(dep);
          visit(defs[dep]);
        }
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(defs[key]);
  needed.delete(key);
  return {
    $schema: full.$schema,
    $id: `${JSON_SCHEMA_ID}#/$defs/${key}`,
    title: key,
    ...defs[key],
    ...(needed.size
      ? { $defs: Object.fromEntries([...needed].sort().map((d) => [d, defs[d]])) }
      : {}),
  };
}
