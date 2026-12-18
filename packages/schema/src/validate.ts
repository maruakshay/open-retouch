import type { z } from 'zod';
import { formatPath, suggestion, type Issue } from './issues.js';
import {
  EditFile,
  LAYER_SCHEMAS,
  LAYER_TYPES,
  LookFile,
  MASK_SCHEMAS,
  MASK_TYPES,
  RETOUCH_OPS,
  RETOUCH_SCHEMAS,
  STEP_OPS,
  STEP_SCHEMAS,
  type EditDocument,
  type MaskType,
} from './schema.js';

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

interface LayerVisit {
  layer: Raw;
  /** JSON path of the layer, e.g. `layers[2].layers[0]`. */
  path: string;
  /** Position inside its own stack (0 = bottom). */
  index: number;
}

/** Every layer object, depth first (groups before their children), from raw or parsed JSON. */
function walkLayers(layers: unknown, base = 'layers'): LayerVisit[] {
  if (!Array.isArray(layers)) return [];
  const out: LayerVisit[] = [];
  layers.forEach((layer: unknown, index) => {
    if (!isObject(layer)) return;
    const path = `${base}[${index}]`;
    out.push({ layer, path, index });
    if (layer.type === 'group') out.push(...walkLayers(layer.layers, `${path}.layers`));
  });
  return out;
}

/** Every step list in the document: top-level `steps` plus each layer's own `steps`. */
function stepLists(doc: Raw): { items: unknown; base: string }[] {
  return [
    { items: doc.steps, base: 'steps' },
    ...walkLayers(doc.layers).map(({ layer, path }) => ({
      items: layer.steps,
      base: `${path}.steps`,
    })),
  ];
}

function shapeKeys(schema: unknown): string[] | undefined {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  return shape ? Object.keys(shape) : undefined;
}

/** The two op lists, so an op placed in the wrong list gets a "move it" hint. */
const LISTS = {
  steps: { ops: STEP_OPS as readonly string[], schemas: STEP_SCHEMAS as Record<string, unknown> },
  retouch: {
    ops: RETOUCH_OPS as readonly string[],
    schemas: RETOUCH_SCHEMAS as Record<string, unknown>,
  },
} as const;
type ListName = keyof typeof LISTS;

/** Keys allowed at a JSON path, used to suggest fixes for unknown fields. */
function allowedKeysAt(
  path: readonly PropertyKey[],
  raw: Raw,
  kindIsLook: boolean,
): string[] | undefined {
  const top = kindIsLook ? LookFile : EditFile;
  if (path.length === 0) return shapeKeys(top);
  const [head, index] = path;
  if (path.length === 2 && (head === 'steps' || head === 'retouch') && typeof index === 'number') {
    const item = (raw[head] as unknown[] | undefined)?.[index];
    const op = isObject(item) ? item.op : undefined;
    if (typeof op === 'string' && op in LISTS[head].schemas)
      return shapeKeys(LISTS[head].schemas[op]);
  }
  if (path.length === 2 && head === 'masks' && typeof index === 'string') {
    const mask = (raw.masks as Raw | undefined)?.[index];
    const type = isObject(mask) ? mask.type : undefined;
    if (typeof type === 'string' && type in MASK_SCHEMAS)
      return shapeKeys(MASK_SCHEMAS[type as MaskType]);
  }
  if (head === 'layers') {
    const target = valueAt(raw, path);
    const parent = valueAt(raw, path.slice(0, -2));
    if (isObject(target) && typeof target.type === 'string' && target.type in LAYER_SCHEMAS)
      return shapeKeys(LAYER_SCHEMAS[target.type as keyof typeof LAYER_SCHEMAS]);
    if (isObject(target) && path.at(-2) === 'steps' && isObject(parent)) {
      const op = target.op;
      if (typeof op === 'string' && op in STEP_SCHEMAS) return shapeKeys(LISTS.steps.schemas[op]);
    }
  }
  if (path.length === 2 && head === 'exports') return shapeKeys(top.shape.exports.unwrap().element);
  if (path.length === 1 && head === 'geometry') return shapeKeys(top.shape.geometry.unwrap());
  return undefined;
}

/** Friendly errors for unknown `op` / mask `type` values, before Zod's generic union error. */
function precheckDiscriminators(raw: Raw): { issues: Issue[]; skip: string[] } {
  const issues: Issue[] = [];
  const skip: string[] = [];
  const opLists: { list: ListName; items: unknown; base: string }[] = [
    { list: 'retouch', items: raw.retouch, base: 'retouch' },
    ...stepLists(raw).map((l) => ({ list: 'steps' as const, ...l })),
  ];
  for (const { list, items, base } of opLists) {
    if (!Array.isArray(items)) continue;
    const other: ListName = list === 'steps' ? 'retouch' : 'steps';
    items.forEach((item: unknown, i) => {
      if (!isObject(item)) return;
      const op = item.op;
      const where = `${base}[${i}]`;
      if (typeof op === 'string' && op in LISTS[list].schemas) return;
      skip.push(where);
      if (typeof op !== 'string') {
        issues.push({
          severity: 'error',
          code: 'unknown_op',
          path: `${where}.op`,
          message: `${list === 'steps' ? 'step' : 'retouch operation'} is missing "op"`,
          hint: `Set "op" to one of: ${LISTS[list].ops.join(', ')}.`,
        });
      } else if (op in LISTS[other].schemas) {
        issues.push({
          severity: 'error',
          code: 'wrong_list',
          path: `${where}.op`,
          message: `"${op}" belongs in "${other}", not "${list}"`,
          hint:
            other === 'retouch'
              ? `Move this entry to the top-level "retouch" array: cleanup is applied to the source image before any steps, so tone changes never re-run it.`
              : `Move this entry to "steps": "retouch" only holds ${RETOUCH_OPS.join(', ')}.`,
        });
      } else {
        issues.push({
          severity: 'error',
          code: 'unknown_op',
          path: `${where}.op`,
          message: `unknown op "${op}"`,
          hint: `${suggestion(op, [...LISTS[list].ops, ...LISTS[other].ops])}Valid ${list} ops: ${LISTS[list].ops.join(', ')}.`,
        });
      }
    });
  }
  for (const { layer, path } of walkLayers(raw.layers)) {
    const type = layer.type;
    if (typeof type === 'string' && type in LAYER_SCHEMAS) continue;
    issues.push({
      severity: 'error',
      code: 'unknown_layer_type',
      path: `${path}.type`,
      message:
        typeof type === 'string' ? `unknown layer type "${type}"` : 'layer is missing "type"',
      hint: `${typeof type === 'string' ? suggestion(type, LAYER_TYPES) : ''}Valid layer types: ${LAYER_TYPES.join(', ')}.`,
    });
    skip.push(path);
  }
  if (isObject(raw.masks)) {
    for (const [name, mask] of Object.entries(raw.masks)) {
      if (!isObject(mask)) continue;
      const where = formatPath(['masks', name]);
      const type = mask.type;
      if (typeof type !== 'string' || !(type in MASK_SCHEMAS)) {
        issues.push({
          severity: 'error',
          code: 'unknown_mask_type',
          path: `${where}.type`,
          message:
            typeof type === 'string' ? `unknown mask type "${type}"` : 'mask is missing "type"',
          hint: `${typeof type === 'string' ? suggestion(type, MASK_TYPES) : ''}Valid types: ${MASK_TYPES.join(', ')}.`,
        });
        skip.push(where);
      }
    }
  }
  return { issues, skip };
}

const REFINE_KEYS = ['feather', 'expand', 'smooth'];

function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = raw;
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[seg];
  }
  return cur;
}

function zodIssueToIssue(issue: z.core.$ZodIssue, raw: Raw, kindIsLook: boolean): Issue {
  const path = formatPath(issue.path);
  if (issue.code === 'unrecognized_keys') {
    const allowed = allowedKeysAt(issue.path, raw, kindIsLook);
    const isMask = issue.path.length === 2 && issue.path[0] === 'masks';
    const hints = issue.keys
      .map((k) => {
        const guess = allowed ? suggestion(k, allowed) : '';
        if (guess) return guess;
        const refineGuess = isMask ? suggestion(k, REFINE_KEYS).match(/"(\w+)"/)?.[1] : undefined;
        return refineGuess
          ? `"${refineGuess}" belongs inside "refine": { "${refineGuess}": … }. `
          : '';
      })
      .join('');
    return {
      severity: 'error',
      code: 'unknown_field',
      path,
      message: `unknown field${issue.keys.length > 1 ? 's' : ''} ${issue.keys.map((k) => `"${k}"`).join(', ')}`,
      hint: `${hints}${allowed ? `Allowed fields here: ${allowed.join(', ')}.` : 'Remove it.'}`,
    };
  }
  if (issue.code === 'too_big' || issue.code === 'too_small') {
    const got = valueAt(raw, issue.path);
    if (typeof got === 'number') {
      const bound = issue.code === 'too_big' ? issue.maximum : issue.minimum;
      const op =
        issue.code === 'too_big' ? (issue.inclusive ? '<=' : '<') : issue.inclusive ? '>=' : '>';
      return {
        severity: 'error',
        code: 'schema',
        path,
        message: `must be ${op} ${String(bound)} (got ${got})`,
      };
    }
  }
  if (
    issue.code === 'too_small' &&
    issue.path.length === 3 &&
    issue.path[0] === 'masks' &&
    issue.path[2] === 'masks'
  ) {
    return {
      severity: 'error',
      code: 'schema',
      path,
      message: 'a combine mask needs at least 2 masks',
      hint: 'To use the opposite of one mask, add "invert": true to that mask (or a copy of it) instead of combining.',
    };
  }
  return { severity: 'error', code: 'schema', path, message: issue.message };
}

/** Ids of every step and retouch operation, with their paths, in file order. */
function collectIds(doc: object): { id: string; path: string }[] {
  const raw = doc as Raw;
  const out: { id: string; path: string }[] = [];
  const lists = [{ items: raw.retouch, base: 'retouch' }, ...stepLists(raw)];
  for (const { items, base } of lists) {
    if (!Array.isArray(items)) continue;
    items.forEach((item: unknown, i) => {
      if (isObject(item) && typeof item.id === 'string')
        out.push({ id: item.id, path: `${base}[${i}]` });
    });
  }
  for (const { layer, path } of walkLayers(raw.layers))
    if (typeof layer.id === 'string') out.push({ id: layer.id, path });
  return out;
}

function duplicateIdIssues(doc: object): Issue[] {
  const issues: Issue[] = [];
  const seen = new Map<string, string>();
  for (const { id, path } of collectIds(doc)) {
    const first = seen.get(id);
    if (first !== undefined) {
      issues.push({
        severity: 'error',
        code: 'duplicate_id',
        path: `${path}.id`,
        message: `id "${id}" is already used by ${first}`,
        hint: 'Ids must be unique across "retouch", "steps" and "layers" so agents can target them. Rename one.',
      });
    } else seen.set(id, path);
  }
  return issues;
}

function unknownMaskIssue(name: string, path: string, defined: string[]): Issue {
  return {
    severity: 'error',
    code: 'unknown_mask',
    path,
    message: `mask "${name}" is not defined`,
    hint: defined.length
      ? `${suggestion(name, defined)}Defined masks: ${defined.join(', ')}.`
      : 'Add it under "masks", or remove the reference.',
  };
}

/**
 * Best-effort reference checks on a document that failed the schema, so agents see
 * duplicate ids and unknown mask names in the same round as schema errors.
 */
function checkRawReferences(raw: Raw): Issue[] {
  const issues = duplicateIdIssues(raw);
  if (raw.extends !== undefined) return issues; // masks may come from the extended file
  const masks = isObject(raw.masks) ? Object.keys(raw.masks) : [];
  for (const { items, base } of [{ items: raw.retouch, base: 'retouch' }, ...stepLists(raw)]) {
    if (!Array.isArray(items)) continue;
    items.forEach((item: unknown, i) => {
      if (!isObject(item)) return;
      for (const key of ['mask', 'region'] as const) {
        const ref = item[key];
        if (typeof ref === 'string' && !masks.includes(ref))
          issues.push(unknownMaskIssue(ref, `${base}[${i}].${key}`, masks));
      }
    });
  }
  for (const { layer, path } of walkLayers(raw.layers))
    if (typeof layer.mask === 'string' && !masks.includes(layer.mask))
      issues.push(unknownMaskIssue(layer.mask, `${path}.mask`, masks));
  return issues;
}

/**
 * Add `stepId` / `maskName` to issues whose path points into a step or mask, so agents can act
 * by id even when array positions differ (e.g. after `extends` merged two files).
 */
export function annotateIssues(issues: Issue[], doc: unknown): Issue[] {
  for (const issue of issues) {
    const layerMatch = /^layers\[\d+\](?:\.layers\[\d+\])*/.exec(issue.path);
    if (layerMatch) {
      const segs = [...layerMatch[0].matchAll(/(layers)\[(\d+)\]/g)].flatMap((m) => [
        m[1]!,
        Number(m[2]),
      ]);
      const layer = valueAt(doc, segs);
      if (isObject(layer) && typeof layer.id === 'string') issue.layerId = layer.id;
      const stepMatch = /^\.steps\[(\d+)\]/.exec(issue.path.slice(layerMatch[0].length));
      if (stepMatch) {
        const step = valueAt(doc, [...segs, 'steps', Number(stepMatch[1])]);
        if (isObject(step) && typeof step.id === 'string') issue.stepId = step.id;
      }
      continue;
    }
    const listMatch = /^(steps|retouch)\[(\d+)\]/.exec(issue.path);
    if (listMatch) {
      const item = valueAt(doc, [listMatch[1]!, Number(listMatch[2])]);
      if (isObject(item) && typeof item.id === 'string') issue.stepId = item.id;
      continue;
    }
    const maskMatch = /^masks(?:\.([A-Za-z_$][\w$-]*)|\["(.+?)"\])/.exec(issue.path);
    if (maskMatch) issue.maskName = maskMatch[1] ?? maskMatch[2];
  }
  return issues;
}

export interface ParseResult {
  document?: EditDocument;
  issues: Issue[];
}

/** Validate one parsed JSON value against the schema (no file system access, no `extends`). */
export function parseDocument(raw: unknown): ParseResult {
  if (!isObject(raw)) {
    return {
      issues: [
        {
          severity: 'error',
          code: 'not_an_object',
          path: '',
          message: 'an edit file must be a JSON object',
          hint: 'Start from examples/basic.json.',
        },
      ],
    };
  }
  if (raw.kind !== undefined && raw.kind !== 'edit' && raw.kind !== 'look') {
    return {
      issues: [
        {
          severity: 'error',
          code: 'unknown_kind',
          path: 'kind',
          message: `unknown kind ${JSON.stringify(raw.kind)}`,
          hint: 'Use "edit" (default, needs "source") or "look" (reusable, no "source").',
        },
      ],
    };
  }
  const kindIsLook = raw.kind === 'look';
  const pre = precheckDiscriminators(raw);
  const result = (kindIsLook ? LookFile : EditFile).safeParse(raw);
  const issues = [...pre.issues];
  if (!result.success) {
    for (const zi of result.error.issues) {
      const path = formatPath(zi.path);
      // Already reported with a better message.
      if (pre.skip.some((p) => path === p || path.startsWith(`${p}.`) || path.startsWith(`${p}[`)))
        continue;
      issues.push(zodIssueToIssue(zi, raw, kindIsLook));
    }
    if (kindIsLook && 'source' in raw) {
      const i = issues.find((x) => x.code === 'unknown_field' && x.path === '');
      if (i) i.hint = 'Looks have no "source". Remove it, or set "kind": "edit".';
    }
    issues.push(...checkRawReferences(raw));
  }
  if (issues.length > 0) return { issues: annotateIssues(issues, raw) };
  return { document: result.data, issues: [] };
}

/** Cross-reference checks that the schema cannot express. Run on the resolved (merged) document. */
export function checkSemantics(doc: EditDocument): Issue[] {
  const issues: Issue[] = [];
  const masks = doc.masks ?? {};
  const maskNames = Object.keys(masks);

  const refMask = (name: string, path: string) => {
    if (!(name in masks)) issues.push(unknownMaskIssue(name, path, maskNames));
  };

  // Combine masks: references + cycles.
  for (const [name, mask] of Object.entries(masks)) {
    if (mask.type !== 'combine') continue;
    mask.masks.forEach((ref, i) => refMask(ref, `${formatPath(['masks', name])}.masks[${i}]`));
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const reportedCycles = new Set<string>();
  const visit = (name: string, trail: string[]) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      const cycle = [...trail.slice(trail.indexOf(name)), name];
      const key = [...cycle].sort().join(',');
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key);
        issues.push({
          severity: 'error',
          code: 'mask_cycle',
          path: formatPath(['masks', name]),
          message: `combine masks form a cycle: ${cycle.join(' → ')}`,
          hint: 'A combine mask cannot depend on itself, directly or indirectly.',
        });
      }
      return;
    }
    const mask = masks[name];
    if (!mask || mask.type !== 'combine') return;
    visiting.add(name);
    for (const ref of mask.masks) visit(ref, [...trail, name]);
    visiting.delete(name);
    done.add(name);
  };
  for (const name of maskNames) visit(name, []);

  issues.push(...duplicateIdIssues(doc));

  // Pen tool: smooth points whose two handles are not on one line get realigned by the renderer.
  for (const [name, mask] of Object.entries(masks)) {
    if (mask.type !== 'path') continue;
    const lists = [
      { nodes: mask.nodes, base: formatPath(['masks', name]) },
      ...(mask.components ?? []).map((c, k) => ({
        nodes: c.nodes,
        base: `${formatPath(['masks', name])}.components[${k}]`,
      })),
    ];
    for (const { nodes, base } of lists) {
      nodes.forEach((n, i) => {
        if (!n.smooth || !n.in || !n.out) return;
        const a = [n.in[0] - n.at[0], n.in[1] - n.at[1]];
        const b = [n.out[0] - n.at[0], n.out[1] - n.at[1]];
        const la = Math.hypot(a[0]!, a[1]!),
          lb = Math.hypot(b[0]!, b[1]!);
        if (la === 0 || lb === 0) return;
        const cos = (a[0]! * b[0]! + a[1]! * b[1]!) / (la * lb);
        if (cos > -Math.cos((3 * Math.PI) / 180)) {
          issues.push({
            severity: 'warning',
            code: 'smooth_handles_adjusted',
            path: `${base}.nodes[${i}]`,
            maskName: name,
            message: `smooth point ${i} has handles that are not on one line; "in" will be turned to line up with "out"`,
            hint: 'Put "in" on the opposite side of the anchor from "out", or remove "smooth" to make it a corner point with independent handles.',
          });
        }
      });
    }
  }

  // Direct mask uses by retouch regions and steps.
  const directlyUsed = new Set<string>();
  (doc.retouch ?? []).forEach((r, i) => {
    if (typeof r.region === 'string') {
      directlyUsed.add(r.region);
      refMask(r.region, `retouch[${i}].region`);
    }
  });

  (doc.steps ?? []).forEach((step, i) => {
    const where = `steps[${i}]`;
    if (step.mask !== undefined) {
      directlyUsed.add(step.mask);
      refMask(step.mask, `${where}.mask`);
    }
    if (step.enabled === false) {
      issues.push({
        severity: 'warning',
        code: 'disabled_step',
        path: `${where}.enabled`,
        message: `step "${step.id}" is disabled and will be skipped`,
      });
    }
    if (step.opacity === 0) {
      issues.push({
        severity: 'warning',
        code: 'no_effect',
        path: `${where}.opacity`,
        message: `step "${step.id}" has opacity 0 and has no effect`,
        hint: 'Remove the step or set "enabled": false to make the intent explicit.',
      });
    }
    const noParams = (() => {
      switch (step.op) {
        case 'highlights-shadows':
          return !step.highlights && !step.shadows;
        case 'whites-blacks':
          return !step.whites && !step.blacks;
        case 'vibrance':
          return !step.vibrance && !step.saturation;
        case 'white-balance':
          return !step.temperature && !step.tint && !step.neutral;
        case 'noise-reduction':
          return !step.luminance && !step.color;
        case 'hsl':
          return Object.values(step.ranges).every(
            (r) => !r || (!r.hue && !r.saturation && !r.luminance),
          );
        case 'color-grade':
          return [step.shadows, step.midtones, step.highlights, step.global].every(
            (w) => !w || (!w.saturation && !w.luminance),
          );
        case 'exposure':
          return step.ev === 0;
        case 'contrast':
        case 'clarity':
        case 'texture':
        case 'dehaze':
        case 'vignette':
          return step.amount === 0;
        default:
          return false;
      }
    })();
    if (noParams) {
      issues.push({
        severity: 'warning',
        code: 'no_effect',
        path: where,
        message: `step "${step.id}" (${step.op}) changes nothing with these values`,
      });
    }
  });
  (doc.retouch ?? []).forEach((r, i) => {
    if (r.enabled === false) {
      issues.push({
        severity: 'warning',
        code: 'disabled_step',
        path: `retouch[${i}].enabled`,
        message: `retouch "${r.id}" is disabled and will be skipped`,
      });
    }
  });

  // Layers: masks, nested step masks, clipping, hidden layers.
  for (const { layer, path, index } of walkLayers(doc.layers)) {
    if (typeof layer.mask === 'string') {
      directlyUsed.add(layer.mask);
      refMask(layer.mask, `${path}.mask`);
    }
    const steps = Array.isArray(layer.steps) ? (layer.steps as Raw[]) : [];
    steps.forEach((step, j) => {
      if (typeof step.mask === 'string') {
        directlyUsed.add(step.mask);
        refMask(step.mask, `${path}.steps[${j}].mask`);
      }
    });
    if (layer.clip === true && index === 0) {
      issues.push({
        severity: 'warning',
        code: 'clip_without_base',
        path: `${path}.clip`,
        message: `layer "${String(layer.id)}" is a clipping mask but has no layer below it in its stack`,
        hint: 'Clipping masks clip to the layer directly below. Move this layer above its base, or remove "clip".',
      });
    }
    if (layer.enabled === false) {
      issues.push({
        severity: 'warning',
        code: 'disabled_step',
        path: `${path}.enabled`,
        message: `layer "${String(layer.id)}" is hidden and will be skipped`,
      });
    }
  }

  // A mask counts as used only if a step/retouch uses it, directly or through a used combine mask.
  const used = new Set<string>();
  const markUsed = (name: string) => {
    if (used.has(name)) return;
    used.add(name);
    const mask = masks[name];
    if (mask?.type === 'combine') mask.masks.forEach(markUsed);
  };
  directlyUsed.forEach(markUsed);
  for (const name of maskNames) {
    if (!used.has(name)) {
      issues.push({
        severity: 'warning',
        code: 'unused_mask',
        path: formatPath(['masks', name]),
        message: `mask "${name}" is defined but not used by any step`,
      });
    }
  }

  if (doc.kind === 'look') {
    for (const [name, mask] of Object.entries(masks)) {
      if (
        ['polygon', 'path', 'brush', 'magic-wand', 'quick-selection', 'ai-segment'].includes(
          mask.type,
        )
      ) {
        issues.push({
          severity: 'warning',
          code: 'image_specific_in_look',
          path: formatPath(['masks', name]),
          message: `"${mask.type}" mask "${name}" depends on one image's content but is in a look`,
          hint: 'Looks are applied to many images. Prefer gradient, radial, range or ai-subject masks.',
        });
      }
    }
    (doc.retouch ?? []).forEach((r, i) => {
      issues.push({
        severity: 'warning',
        code: 'image_specific_in_look',
        path: `retouch[${i}]`,
        message: `retouch "${r.id}" targets one image's content but is in a look`,
        hint: 'Put retouch operations in each edit file, not in a shared look.',
      });
    });
  } else if (!doc.exports || doc.exports.length === 0) {
    issues.push({
      severity: 'warning',
      code: 'no_exports',
      path: 'exports',
      message: 'no exports defined',
      hint: 'Add e.g. { "format": "jpg", "quality": 90 }, or pass --format to `openretouch export`.',
    });
  }

  return annotateIssues(issues, doc);
}
