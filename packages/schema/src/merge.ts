import type { EditDocument, Layer, RetouchStep, Step } from './schema.js';

/** Base items in order; a child item with the same id replaces it in place; new ids are appended. */
function mergeById<T extends { id: string }>(base: T[] = [], child: T[] = []): T[] {
  const childIds = new Map(child.map((s) => [s.id, s]));
  const baseIds = new Set(base.map((s) => s.id));
  return [...base.map((s) => childIds.get(s.id) ?? s), ...child.filter((s) => !baseIds.has(s.id))];
}

/**
 * Merge a child document onto the document it `extends`.
 * - steps, retouch and layers: replaced by id in place, new ids appended
 * - masks: merged by name, child wins
 * - geometry, exports, meta: inherited only when the child omits them
 */
export function mergeDocuments<T extends EditDocument>(base: EditDocument, child: T): T {
  const merged: T = { ...child };
  delete merged.extends;
  const masks = { ...base.masks, ...child.masks };
  if (Object.keys(masks).length) merged.masks = masks;
  const retouch: RetouchStep[] = mergeById(base.retouch, child.retouch);
  if (retouch.length) merged.retouch = retouch;
  const steps: Step[] = mergeById(base.steps, child.steps);
  if (steps.length) merged.steps = steps;
  const layers: Layer[] = mergeById(base.layers, child.layers);
  if (layers.length) merged.layers = layers;
  const geometry = child.geometry ?? base.geometry;
  if (geometry) merged.geometry = geometry;
  const exportsList = child.exports ?? base.exports;
  if (exportsList) merged.exports = exportsList;
  const meta = child.meta ?? base.meta;
  if (meta) merged.meta = meta;
  return merged;
}
