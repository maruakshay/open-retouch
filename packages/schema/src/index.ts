// Pure entry: no Node built-ins, safe for browsers (e.g. the future web studio).
// File loading lives in `@openretouch/schema/node`.
export * from './schema.js';
export * from './issues.js';
export { parseDocument, checkSemantics, annotateIssues, type ParseResult } from './validate.js';
export { mergeDocuments } from './merge.js';
export { migrate, MIGRATIONS, type Migration, type MigrateResult } from './migrate.js';
export {
  editFileJsonSchema,
  editFileJsonSchemaSlice,
  schemaCatalog,
  sliceNames,
  JSON_SCHEMA_ID,
} from './json-schema.js';
export { fileReferences, type FileRef } from './refs.js';
