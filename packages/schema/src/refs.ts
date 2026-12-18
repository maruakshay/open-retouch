import type { EditDocument } from './schema.js';

/** One file an edit document refers to (other than `source` and `extends`). */
export interface FileRef {
  /** JSON path of the field, e.g. `steps[2].file` or `layers[0].layers[1].fontFile`. */
  path: string;
  /** The path as written (relative to the file that declared it). */
  file: string;
  /** Human name used in messages: "LUT", "image layer", "font", "pattern". */
  what: string;
  stepId?: string;
  layerId?: string;
  /** Replace the path in the document (used when rebasing paths across `extends`). */
  set(file: string): void;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Every file referenced by a document: LUTs in steps (top-level and per layer), placed images,
 * font files and fill patterns in layers (including nested groups). Setters mutate `doc`.
 */
export function fileReferences(doc: EditDocument): FileRef[] {
  const refs: FileRef[] = [];
  const steps = (list: unknown, base: string, layerId?: string) => {
    if (!Array.isArray(list)) return;
    list.forEach((step: unknown, i) => {
      if (!isObj(step) || step.op !== 'lut' || typeof step.file !== 'string') return;
      refs.push({
        path: `${base}[${i}].file`,
        file: step.file,
        what: 'LUT',
        stepId: typeof step.id === 'string' ? step.id : undefined,
        ...(layerId ? { layerId } : {}),
        set: (f) => (step.file = f),
      });
    });
  };
  const layers = (list: unknown, base: string) => {
    if (!Array.isArray(list)) return;
    list.forEach((layer: unknown, i) => {
      if (!isObj(layer)) return;
      const where = `${base}[${i}]`;
      const layerId = typeof layer.id === 'string' ? layer.id : undefined;
      const add = (holder: Obj, key: string, what: string, path: string) => {
        const value = holder[key];
        if (typeof value === 'string')
          refs.push({ path, file: value, what, layerId, set: (f) => (holder[key] = f) });
      };
      if (layer.type === 'image') add(layer, 'file', 'image layer', `${where}.file`);
      if (layer.type === 'text') add(layer, 'fontFile', 'font', `${where}.fontFile`);
      if (layer.type === 'fill' && isObj(layer.pattern))
        add(layer.pattern, 'file', 'pattern', `${where}.pattern.file`);
      steps(layer.steps, `${where}.steps`, layerId);
      if (layer.type === 'group') layers(layer.layers, `${where}.layers`);
    });
  };
  steps(doc.steps, 'steps');
  layers(doc.layers, 'layers');
  return refs;
}
