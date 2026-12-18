/**
 * openretouch edit-file schema, version 1.
 *
 * Conventions (read docs/edit-file.md for the full reference):
 * - Coordinates are normalized 0–1, origin top-left, relative to the SOURCE image (before geometry).
 *   Mask geometry (gradients, radials, polygons, pen paths, brushes) may extend past the frame (−1…2).
 * - Lengths (feather, blur radius, brush size, …) are fractions of the source image's long edge,
 *   so a proxy render matches the full-resolution render. Sharpen radius is the one exception.
 * - Sliders are −100…100 with 0 = no change, matching the vocabulary of Lightroom/ACR.
 * - Every object is strict: unknown keys are errors, so typos never silently do nothing.
 */
import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;

/**
 * Register a schema (the same instance, not a clone) under a stable name, so the exported
 * JSON Schema uses readable `$defs/<id>` entries instead of inlining everything.
 *
 * This mutates Zod's global registry, which `z.toJSONSchema` reads by default. `add` throws when
 * the id is already taken, which only happens if this module is evaluated twice in one process
 * (e.g. both the src and dist builds are loaded); the first registration is equivalent, so the
 * error is ignored on purpose.
 */
const named = <T extends z.ZodType>(schema: T, id: string): T => {
  try {
    z.globalRegistry.add(schema, { ...z.globalRegistry.get(schema), id });
  } catch {
    // Already registered (module evaluated twice in one process): the existing entry is fine.
  }
  return schema;
};
export const pascal = (s: string) =>
  s.replace(/(^|-)(\w)/g, (_m, _sep, c: string) => c.toUpperCase());

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const Unit = z.number().min(0).max(1);

export const Id = named(
  z
    .string()
    .max(64)
    .regex(
      /^[a-z][a-z0-9_-]*$/,
      'must start with a lowercase letter and contain only lowercase letters, digits, "-" or "_"',
    ),
  'Id',
);

export const NPoint = named(
  z
    .tuple([Unit, Unit])
    .describe('Normalized [x, y] in 0–1, origin top-left, relative to the source image.'),
  'NPoint',
);

export const MPoint = named(
  z
    .tuple([z.number().min(-1).max(2), z.number().min(-1).max(2)])
    .describe(
      'Mask point [x, y], normalized to the source image. May lie outside the frame (−1…2), e.g. a gradient that starts above the image.',
    ),
  'MPoint',
);

export const NBox = named(
  z
    .tuple([Unit, Unit, Unit, Unit])
    .describe('Normalized [x0, y0, x1, y1] in 0–1 with x0 < x1 and y0 < y1.')
    .refine(([x0, y0, x1, y1]) => x0 < x1 && y0 < y1, {
      message: 'box must be [x0, y0, x1, y1] with x0 < x1 and y0 < y1',
    }),
  'NBox',
);

export const HexColor = named(
  z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex color like "#ffffff"'),
  'HexColor',
);

const slider = (description: string) => z.number().min(-100).max(100).describe(description);

const LongEdgeFraction = (max: number, description: string) =>
  z.number().min(0).max(max).describe(`${description} Fraction of the source image's long edge.`);

const Provider = named(
  z
    .string()
    .min(1)
    .describe(
      'Optional provider hint, e.g. "local" or "fal". The result never depends on it being honored.',
    ),
  'Provider',
);

const Seed = named(
  z.number().int().min(0).max(4294967295).describe('Random seed for reproducibility.'),
  'Seed',
);

// ---------------------------------------------------------------------------
// Masks
// ---------------------------------------------------------------------------

export const MaskRefine = named(
  z
    .strictObject({
      feather: LongEdgeFraction(0.5, 'Gaussian feather radius.').optional(),
      expand: z
        .number()
        .min(-0.25)
        .max(0.25)
        .describe(
          'Select and Mask › Shift Edge: grow (+) or shrink (−) the mask edge. Fraction of the long edge.',
        )
        .optional(),
      smooth: Unit.describe(
        'Edge-aware smoothing: snaps soft edges to image detail (0–1).',
      ).optional(),
      radius: LongEdgeFraction(
        0.1,
        'Select and Mask › Edge Detection Radius: width of the band around the edge that is re-computed from the image, so the edge follows real detail (hair, fur, soft outlines). Fraction of the long edge.',
      ).optional(),
      smartRadius: z
        .boolean()
        .describe('Select and Mask › Smart Radius: vary the radius between hard and soft edges.')
        .optional(),
      mode: z
        .enum(['color-aware', 'object-aware'])
        .describe(
          'Select and Mask refine mode: color-aware for simple, high-contrast backgrounds; object-aware for hair and busy backgrounds (default color-aware).',
        )
        .optional(),
      contrast: z
        .number()
        .min(0)
        .max(100)
        .describe('Select and Mask › Contrast, 0–100 %: hardens a soft edge.')
        .optional(),
      decontaminate: z
        .number()
        .min(0)
        .max(100)
        .describe(
          'Select and Mask › Decontaminate Colors, 0–100 %: replaces background color bleeding into edge pixels (removes halos).',
        )
        .optional(),
      antiAlias: z
        .boolean()
        .describe('Anti-aliased edge (Make Selection › Anti-aliased). Default true.')
        .optional(),
    })
    .describe(
      'Post-processing applied to the mask after it is computed (Photoshop: Select and Mask). Order: anti-alias → radius (edge detection) → smooth → contrast → expand (Shift Edge) → feather.',
    ),
  'MaskRefine',
);

const maskBase = {
  invert: named(z.boolean().describe('Invert the mask after refine.'), 'MaskInvert').optional(),
  density: named(
    Unit.describe('Maximum mask strength, 0–1 (default 1).'),
    'MaskDensity',
  ).optional(),
  refine: MaskRefine.optional(),
};

export const BrushStroke = z.strictObject({
  points: z.array(MPoint).min(1).describe('Stroke path in normalized coordinates.'),
  size: z.number().gt(0).max(1).describe('Brush diameter. Fraction of the long edge.'),
  hardness: Unit.describe('0 = very soft edge, 1 = hard edge (default 0.5).').optional(),
  erase: z.boolean().describe('Subtract this stroke instead of adding it.').optional(),
});

const LinearGradientMask = z.strictObject({
  type: z.literal('linear-gradient'),
  from: MPoint.describe('Point where the mask is fully on (1). May be outside the frame.'),
  to: MPoint.describe('Point where the mask is fully off (0). May be outside the frame.'),
  ...maskBase,
});

const RadialMask = z.strictObject({
  type: z.literal('radial'),
  center: MPoint.describe('Ellipse center. May be outside the frame (off-canvas light).'),
  radius: z.number().gt(0).max(2).describe('Radius as a fraction of the long edge.'),
  aspect: z
    .number()
    .min(0.05)
    .max(20)
    .describe('Width/height ratio of the ellipse (default 1 = circle in pixels).')
    .optional(),
  rotation: z.number().min(-180).max(180).describe('Ellipse rotation in degrees.').optional(),
  feather: Unit.describe('Soft falloff as a fraction of the radius (default 0.5).').optional(),
  ...maskBase,
});

const PolygonMask = z.strictObject({
  type: z.literal('polygon'),
  points: z.array(MPoint).min(3).describe('Closed polygon vertices.'),
  ...maskBase,
});

/**
 * Pen-tool path (Photoshop's Pen tool): anchor points with optional Bézier direction handles.
 * Handles are absolute positions (same space as `at`), like the direction points you drag in an
 * editor. Point types follow Photoshop:
 * - corner point: no handles, or handles that move independently;
 * - smooth point (`smooth: true`): both handles stay on one line through the anchor; a missing
 *   handle mirrors the other, and an `in` handle off that line is turned onto it (its length kept).
 * Paths used as masks are always closed: the last node connects back to the first.
 */
function pathNode<P extends z.ZodType>(point: P) {
  return z.strictObject({
    at: point.describe('Anchor point.'),
    in: point.describe('Direction point controlling the curve coming INTO this anchor.').optional(),
    out: point.describe('Direction point controlling the curve LEAVING this anchor.').optional(),
    smooth: z
      .boolean()
      .describe(
        'Smooth point: handles stay collinear through the anchor; a missing handle mirrors the other.',
      )
      .optional(),
    corner: z
      .boolean()
      .describe('In a "curvature" path: make this a sharp corner instead of a computed curve.')
      .optional(),
  });
}
type NodeLike = { in?: unknown; out?: unknown; smooth?: boolean };
const hasCurves = (nodes: NodeLike[], curvature?: boolean) =>
  nodes.length >= 3 || (!curvature && nodes.some((n) => n.in !== undefined || n.out !== undefined));
const pathNodesRule = {
  message: 'a path with only corner points needs at least 3 nodes',
  path: ['nodes'],
};

export const PathNode = pathNode(MPoint);

export const PATH_OPERATIONS = ['combine', 'subtract', 'intersect', 'exclude'] as const;

export const PathComponent = z
  .strictObject({
    op: z
      .enum(PATH_OPERATIONS)
      .describe(
        'Photoshop path operation with everything before it: combine (add), subtract (cut a hole), intersect (keep the overlap), exclude (remove the overlap).',
      ),
    nodes: z.array(PathNode).min(2).describe('Anchors of this component, closed automatically.'),
    curvature: z
      .boolean()
      .describe("Curvature Pen: compute smooth curves through the anchors (default: the path's).")
      .optional(),
  })
  .refine((c) => hasCurves(c.nodes, c.curvature), pathNodesRule);

/** Magnetic Lasso / Freeform Pen "Magnetic": the outline snaps to the strongest nearby edge. */
export const EdgeSnap = z
  .strictObject({
    width: z
      .number()
      .gt(0)
      .max(0.05)
      .describe(
        'Magnetic Width: how far from the drawn outline to look for an edge. Fraction of the long edge (Photoshop: 1–256 px).',
      ),
    contrast: z
      .number()
      .min(1)
      .max(100)
      .describe(
        'Magnetic Contrast, 1–100 %: minimum edge strength to snap to; weaker edges keep the drawn outline (default 10).',
      )
      .optional(),
  })
  .describe('Snap the outline to image edges (Magnetic Lasso / magnetic pen).');

const PathMask = z
  .strictObject({
    type: z.literal('path'),
    nodes: z
      .array(PathNode)
      .min(2)
      .describe(
        'Pen-tool anchors of the first path component, in drawing order (either direction). Closed automatically.',
      ),
    curvature: z
      .boolean()
      .describe(
        'Curvature Pen: anchors without handles get smooth curves computed through them; mark sharp anchors with "corner": true.',
      )
      .optional(),
    components: z
      .array(PathComponent)
      .max(64)
      .describe(
        'More path components, applied in order with their path operation (Photoshop Path Operations). Use "subtract" for holes, e.g. the gap between legs.',
      )
      .optional(),
    snap: EdgeSnap.optional(),
    ...maskBase,
  })
  .refine((m) => hasCurves(m.nodes, m.curvature), pathNodesRule);

const SAMPLE_SIZES = ['point', '3x3', '5x5', '11x11', '31x31', '51x51', '101x101'] as const;

const MagicWandMask = z.strictObject({
  type: z.literal('magic-wand'),
  points: z
    .array(
      z.strictObject({
        at: NPoint.describe('Where you click.'),
        mode: z
          .enum(['add', 'subtract', 'intersect'])
          .describe('Selection mode for this click (default add).')
          .optional(),
      }),
    )
    .min(1)
    .describe('Clicks, applied in order (the first one starts the selection).'),
  tolerance: z
    .number()
    .int()
    .min(0)
    .max(255)
    .describe('Range of color values selected, 0 (narrow) – 255 (broad). Default 32.')
    .optional(),
  contiguous: z
    .boolean()
    .describe('Select only connected areas of similar color (default true).')
    .optional(),
  sampleSize: z
    .enum(SAMPLE_SIZES)
    .describe('Area averaged at each click (default point).')
    .optional(),
  ...maskBase,
});

const QuickSelectionMask = z.strictObject({
  type: z.literal('quick-selection'),
  strokes: z
    .array(BrushStroke)
    .min(1)
    .describe(
      'Paint over the area; the selection grows out to the nearest image edges. A stroke with "erase": true subtracts.',
    ),
  enhanceEdge: z
    .boolean()
    .describe('Enhance Edge: smoother, more refined edge (default false).')
    .optional(),
  ...maskBase,
});

const BrushMask = z.strictObject({
  type: z.literal('brush'),
  strokes: z.array(BrushStroke).min(1),
  ...maskBase,
});

const LuminanceRangeMask = z
  .strictObject({
    type: z.literal('luminance-range'),
    range: z
      .tuple([Unit, Unit])
      .describe('[low, high] perceptual luminance (0 = black, 1 = white).'),
    softness: Unit.describe(
      'Width of the soft falloff outside the range (default 0.1).',
    ).optional(),
    ...maskBase,
  })
  .refine((m) => m.range[0] <= m.range[1], {
    message: 'range must be [low, high] with low <= high',
    path: ['range'],
  });

const ColorRangeMask = z.strictObject({
  type: z.literal('color-range'),
  color: HexColor.describe('Target color (sRGB hex), e.g. sampled from the proxy image.'),
  tolerance: z
    .number()
    .min(0)
    .max(100)
    .describe('Max ΔE2000 distance fully selected (default 15).')
    .optional(),
  softness: Unit.describe('Falloff beyond the tolerance (default 0.5).').optional(),
  ...maskBase,
});

const AiSubjectMask = z.strictObject({
  type: z.literal('ai-subject'),
  provider: Provider.optional(),
  model: z.string().min(1).describe('Optional model id from `openretouch models list`.').optional(),
  ...maskBase,
});

export const SegmentPoint = z.strictObject({
  at: NPoint,
  label: z.enum(['include', 'exclude']),
});

const AiSegmentMask = z.strictObject({
  type: z.literal('ai-segment'),
  prompt: z
    .strictObject({
      box: NBox.describe('Bounding box around the object to segment.').optional(),
      points: z.array(SegmentPoint).min(1).optional(),
    })
    .refine((p) => p.box !== undefined || p.points !== undefined, {
      message: 'prompt needs a "box", "points", or both',
    }),
  provider: Provider.optional(),
  model: z.string().min(1).optional(),
  ...maskBase,
});

const CombineMask = z.strictObject({
  type: z.literal('combine'),
  op: z
    .enum(['add', 'subtract', 'intersect'])
    .describe('add = union (max), subtract = first minus the rest, intersect = min.'),
  masks: z.array(Id).min(2).describe('Names of other masks in this file, combined in order.'),
  ...maskBase,
});

export const MASK_SCHEMAS = {
  'linear-gradient': LinearGradientMask,
  radial: RadialMask,
  polygon: PolygonMask,
  path: PathMask,
  brush: BrushMask,
  'magic-wand': MagicWandMask,
  'quick-selection': QuickSelectionMask,
  'luminance-range': LuminanceRangeMask,
  'color-range': ColorRangeMask,
  'ai-subject': AiSubjectMask,
  'ai-segment': AiSegmentMask,
  combine: CombineMask,
} as const;

for (const [type, schema] of Object.entries(MASK_SCHEMAS)) named(schema, `${pascal(type)}Mask`);
named(BrushStroke, 'BrushStroke');
named(PathNode, 'PathNode');
named(PathComponent, 'PathComponent');
named(EdgeSnap, 'EdgeSnap');
named(SegmentPoint, 'SegmentPoint');

export type MaskType = keyof typeof MASK_SCHEMAS;
export const MASK_TYPES = Object.keys(MASK_SCHEMAS) as MaskType[];

export const Mask = named(
  z.discriminatedUnion('type', [
    LinearGradientMask,
    RadialMask,
    PolygonMask,
    PathMask,
    BrushMask,
    MagicWandMask,
    QuickSelectionMask,
    LuminanceRangeMask,
    ColorRangeMask,
    AiSubjectMask,
    AiSegmentMask,
    CombineMask,
  ]),
  'Mask',
);

// ---------------------------------------------------------------------------
// Regions (for retouch operations): a mask name or an inline shape
// ---------------------------------------------------------------------------

const BoxRegion = z.strictObject({ type: z.literal('box'), box: NBox });
const PolygonRegion = z.strictObject({
  type: z.literal('polygon'),
  points: z.array(NPoint).min(3),
});
const PathRegion = z
  .strictObject({
    type: z.literal('path'),
    nodes: z.array(pathNode(NPoint)).min(2),
    curvature: z.boolean().optional(),
  })
  .refine((r) => hasCurves(r.nodes, r.curvature), pathNodesRule);
const BrushRegion = z.strictObject({
  type: z.literal('brush'),
  strokes: z.array(BrushStroke).min(1),
});

export const Region = z
  .union([
    Id.describe('Name of a mask defined in "masks".'),
    z.discriminatedUnion('type', [BoxRegion, PolygonRegion, PathRegion, BrushRegion]),
  ])
  .describe('Area to retouch: a mask name, or an inline box/polygon/path/brush shape.');

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

export const BLEND_MODES = [
  'normal',
  'luminosity',
  'color',
  'multiply',
  'screen',
  'overlay',
  'soft-light',
] as const;

const stepBase = {
  id: named(
    Id.describe('Stable, unique id. Agents target steps by id ("make step look weaker").'),
    'StepId',
  ),
  mask: named(
    Id.describe('Name of a mask in "masks". Omit to apply to the whole image.'),
    'StepMask',
  ).optional(),
  opacity: named(
    Unit.describe('Blend strength of this step, 0–1 (default 1).'),
    'StepOpacity',
  ).optional(),
  blend: named(
    z
      .enum(BLEND_MODES)
      .describe(
        'How the step result blends with its input (default normal). "luminosity" changes tone without shifting hue/saturation; "color" changes color without changing tone. Maps to PSD layer blend modes.',
      ),
    'StepBlend',
  ).optional(),
  enabled: named(
    z.boolean().describe('Set false to skip the step without deleting it.'),
    'StepEnabled',
  ).optional(),
  note: named(
    z
      .string()
      .max(500)
      .describe('Why this step exists, in senior-editor terms. Ignored by the renderer.'),
    'StepNote',
  ).optional(),
};

const Curve = z
  .array(NPoint)
  .min(2)
  .max(16)
  .describe('Control points [input, output] in 0–1, inputs strictly increasing.')
  .refine((pts) => pts.every((p, i) => i === 0 || p[0] > (pts[i - 1]?.[0] ?? -1)), {
    message: 'curve inputs (x) must be strictly increasing',
  });

const HslAdjust = z.strictObject({
  hue: slider('Hue shift.').optional(),
  saturation: slider('Saturation change.').optional(),
  luminance: slider('Luminance change.').optional(),
});

export const HSL_RANGES = [
  'red',
  'orange',
  'yellow',
  'green',
  'aqua',
  'blue',
  'purple',
  'magenta',
] as const;

const ExposureStep = z.strictObject({
  op: z.literal('exposure'),
  ev: z.number().min(-5).max(5).describe('Exposure change in stops (linear light).'),
  ...stepBase,
});

const ContrastStep = z.strictObject({
  op: z.literal('contrast'),
  amount: slider('Global contrast around middle gray.'),
  ...stepBase,
});

const HighlightsShadowsStep = z.strictObject({
  op: z.literal('highlights-shadows'),
  highlights: slider('Negative recovers bright areas.').optional(),
  shadows: slider('Positive opens dark areas.').optional(),
  ...stepBase,
});

const WhitesBlacksStep = z.strictObject({
  op: z.literal('whites-blacks'),
  whites: slider('Sets the white clipping point.').optional(),
  blacks: slider('Sets the black clipping point.').optional(),
  ...stepBase,
});

const LevelsStep = z
  .strictObject({
    op: z.literal('levels'),
    channel: z.enum(['rgb', 'r', 'g', 'b']).describe('Channel to adjust (default rgb).').optional(),
    inputBlack: Unit.optional(),
    inputWhite: Unit.optional(),
    gamma: z.number().min(0.1).max(10).describe('Midtone gamma (default 1).').optional(),
    outputBlack: Unit.optional(),
    outputWhite: Unit.optional(),
    ...stepBase,
  })
  .refine((s) => (s.inputBlack ?? 0) < (s.inputWhite ?? 1), {
    message: 'inputBlack must be less than inputWhite',
    path: ['inputBlack'],
  });

const CurvesStep = z
  .strictObject({
    op: z.literal('curves'),
    rgb: Curve.describe('Master curve, applied to all channels (perceptual encoding).').optional(),
    r: Curve.optional(),
    g: Curve.optional(),
    b: Curve.optional(),
    ...stepBase,
  })
  .refine((s) => s.rgb ?? s.r ?? s.g ?? s.b, {
    message: 'curves needs at least one of "rgb", "r", "g", "b"',
  });

const WhiteBalanceStep = z.strictObject({
  op: z.literal('white-balance'),
  temperature: slider(
    'Positive = warmer (toward yellow), negative = cooler (toward blue).',
  ).optional(),
  tint: slider('Positive = magenta, negative = green.').optional(),
  neutral: NBox.describe(
    'Optional region that should be neutral gray (eyedropper). Applied first; temperature/tint then fine-tune.',
  ).optional(),
  ...stepBase,
});

const HslStep = z.strictObject({
  op: z.literal('hsl'),
  ranges: z
    .strictObject(
      Object.fromEntries(HSL_RANGES.map((r) => [r, HslAdjust.optional()])) as {
        [K in (typeof HSL_RANGES)[number]]: z.ZodOptional<typeof HslAdjust>;
      },
    )
    .describe('Per color range adjustments.'),
  ...stepBase,
});

const VibranceStep = z.strictObject({
  op: z.literal('vibrance'),
  vibrance: slider('Saturation boost that protects already-saturated colors and skin.').optional(),
  saturation: slider('Uniform saturation change.').optional(),
  ...stepBase,
});

const LutStep = z.strictObject({
  op: z.literal('lut'),
  file: z
    .string()
    .regex(/\.cube$/i, 'must be a .cube file')
    .describe('Path to a .cube LUT, relative to the file that declares the step.'),
  ...stepBase,
});

const VignetteStep = z.strictObject({
  op: z.literal('vignette'),
  amount: slider('Negative darkens the corners, positive lightens.'),
  midpoint: Unit.describe('How far the effect reaches toward the center (default 0.5).').optional(),
  roundness: slider('−100 = follows the frame, 100 = circle.').optional(),
  feather: Unit.describe('Edge softness (default 0.5).').optional(),
  ...stepBase,
});

const ClarityStep = z.strictObject({
  op: z.literal('clarity'),
  amount: slider('Local midtone contrast.'),
  radius: LongEdgeFraction(0.1, 'Detail size affected (default 0.01).').optional(),
  ...stepBase,
});

const SharpenStep = z.strictObject({
  op: z.literal('sharpen'),
  amount: z.number().min(0).max(500).describe('Unsharp-mask amount in percent.'),
  radius: z
    .number()
    .min(0.1)
    .max(5)
    .describe('Radius in FULL-RESOLUTION pixels (the one unit that is not resolution-independent).')
    .optional(),
  threshold: Unit.describe(
    'Ignore luminance differences below this (protects noise/skin).',
  ).optional(),
  ...stepBase,
});

const NoiseReductionStep = z.strictObject({
  op: z.literal('noise-reduction'),
  luminance: z.number().min(0).max(100).optional(),
  color: z.number().min(0).max(100).optional(),
  detail: z.number().min(0).max(100).describe('Detail to preserve (default 50).').optional(),
  ...stepBase,
});

const GrainStep = z.strictObject({
  op: z.literal('grain'),
  amount: z.number().min(0).max(100),
  size: z.number().min(0).max(100).describe('Grain size (default 25).').optional(),
  roughness: z.number().min(0).max(100).describe('Grain irregularity (default 50).').optional(),
  seed: Seed.optional(),
  ...stepBase,
});

const TextureStep = z.strictObject({
  op: z.literal('texture'),
  amount: slider(
    'Fine-detail contrast (smaller scale than clarity). Negative smooths skin while keeping pores; positive adds bite.',
  ),
  ...stepBase,
});

const DehazeStep = z.strictObject({
  op: z.literal('dehaze'),
  amount: slider('Positive removes atmospheric haze; negative adds haze/glow.'),
  ...stepBase,
});

const GradeWheel = named(
  z.strictObject({
    hue: z.number().min(0).max(360).describe('Tint hue in degrees (0 red, 60 yellow, 200 teal…).'),
    saturation: z.number().min(0).max(100).describe('Tint strength.'),
    luminance: slider('Brightness change for this tonal range.').optional(),
  }),
  'GradeWheel',
);

const ColorGradeStep = z
  .strictObject({
    op: z.literal('color-grade'),
    shadows: GradeWheel.optional(),
    midtones: GradeWheel.optional(),
    highlights: GradeWheel.optional(),
    global: GradeWheel.optional(),
    blending: z
      .number()
      .min(0)
      .max(100)
      .describe('Overlap between the tonal ranges (default 50).')
      .optional(),
    balance: slider('Shifts the shadow/highlight split point (− favors shadows).').optional(),
    ...stepBase,
  })
  .refine((s) => s.shadows ?? s.midtones ?? s.highlights ?? s.global, {
    message: 'color-grade needs at least one of "shadows", "midtones", "highlights", "global"',
  });

const FillStep = z.strictObject({
  op: z.literal('fill'),
  color: HexColor.describe(
    'Solid color (sRGB). Usually combined with a mask, e.g. a clean white background.',
  ),
  ...stepBase,
});

// ---------------------------------------------------------------------------
// Retouch (cleanup): applied to the SOURCE image before any steps
// ---------------------------------------------------------------------------

const retouchBase = {
  id: stepBase.id,
  opacity: stepBase.opacity,
  enabled: stepBase.enabled,
  note: stepBase.note,
};

const HealRetouch = z.strictObject({
  op: z.literal('heal'),
  region: Region.describe('Blemish/dust area; the source texture is found automatically.'),
  ...retouchBase,
});

const CloneRetouch = z.strictObject({
  op: z.literal('clone'),
  region: Region,
  offset: z
    .tuple([z.number().min(-1).max(1), z.number().min(-1).max(1)])
    .describe('Normalized [dx, dy] from the region to the clone source.'),
  ...retouchBase,
});

const InpaintRetouch = z.strictObject({
  op: z.literal('inpaint'),
  region: Region.describe('Area to remove and fill from surrounding content.'),
  provider: Provider.optional(),
  model: z.string().min(1).optional(),
  seed: Seed.optional(),
  ...retouchBase,
});

const GenerativeFillRetouch = z.strictObject({
  op: z.literal('generative-fill'),
  region: Region,
  prompt: z.string().min(1).max(2000).describe('What to generate inside the region.'),
  negativePrompt: z.string().max(2000).optional(),
  provider: Provider.optional(),
  model: z.string().min(1).optional(),
  seed: Seed.optional(),
  ...retouchBase,
});

export const RETOUCH_SCHEMAS = {
  heal: HealRetouch,
  clone: CloneRetouch,
  inpaint: InpaintRetouch,
  'generative-fill': GenerativeFillRetouch,
} as const;

for (const [op, schema] of Object.entries(RETOUCH_SCHEMAS)) named(schema, `${pascal(op)}Retouch`);

export type RetouchOp = keyof typeof RETOUCH_SCHEMAS;
export const RETOUCH_OPS = Object.keys(RETOUCH_SCHEMAS) as RetouchOp[];

/**
 * Retouch ops whose pixels come from a model. Their results are recorded in the `.lock.json`
 * sidecar and cached by source hash + region + parameters, so tone/color changes never re-run them.
 */
export const GENERATIVE_OPS: readonly RetouchOp[] = ['inpaint', 'generative-fill'];

export const RetouchStep = named(
  z.discriminatedUnion('op', [HealRetouch, CloneRetouch, InpaintRetouch, GenerativeFillRetouch]),
  'RetouchStep',
);

// ---------------------------------------------------------------------------
// Steps registry
// ---------------------------------------------------------------------------

export const STEP_SCHEMAS = {
  exposure: ExposureStep,
  contrast: ContrastStep,
  'highlights-shadows': HighlightsShadowsStep,
  'whites-blacks': WhitesBlacksStep,
  levels: LevelsStep,
  curves: CurvesStep,
  'white-balance': WhiteBalanceStep,
  hsl: HslStep,
  vibrance: VibranceStep,
  lut: LutStep,
  vignette: VignetteStep,
  clarity: ClarityStep,
  texture: TextureStep,
  dehaze: DehazeStep,
  'color-grade': ColorGradeStep,
  sharpen: SharpenStep,
  'noise-reduction': NoiseReductionStep,
  grain: GrainStep,
  fill: FillStep,
} as const;

for (const [op, schema] of Object.entries(STEP_SCHEMAS)) named(schema, `${pascal(op)}Step`);

export type StepOp = keyof typeof STEP_SCHEMAS;
export const STEP_OPS = Object.keys(STEP_SCHEMAS) as StepOp[];

export const Step = named(
  z.discriminatedUnion('op', [
    ExposureStep,
    ContrastStep,
    HighlightsShadowsStep,
    WhitesBlacksStep,
    LevelsStep,
    CurvesStep,
    WhiteBalanceStep,
    HslStep,
    VibranceStep,
    LutStep,
    VignetteStep,
    ClarityStep,
    TextureStep,
    DehazeStep,
    ColorGradeStep,
    SharpenStep,
    NoiseReductionStep,
    GrainStep,
    FillStep,
  ]),
  'Step',
);

// ---------------------------------------------------------------------------
// Layers (Photoshop-style compositing, applied after steps, before geometry)
// ---------------------------------------------------------------------------
//
// The canvas is the source image frame. Layers are composited bottom → top in array order.
// Positions and sizes use the same units as masks: normalized canvas coordinates, lengths as
// fractions of the canvas long edge.

/** Photoshop's layer blend modes (a superset of step blend modes). */
export const LAYER_BLEND_MODES = [
  'normal',
  'dissolve',
  'darken',
  'multiply',
  'color-burn',
  'linear-burn',
  'darker-color',
  'lighten',
  'screen',
  'color-dodge',
  'linear-dodge',
  'lighter-color',
  'overlay',
  'soft-light',
  'hard-light',
  'vivid-light',
  'linear-light',
  'pin-light',
  'hard-mix',
  'difference',
  'exclusion',
  'subtract',
  'divide',
  'hue',
  'saturation',
  'color',
  'luminosity',
] as const;

const Length = z.number().min(0).max(4);
const Angle = z.number().min(-360).max(360);
const FilePath = z.string().min(1);

export const GradientStop = z.strictObject({
  at: Unit.describe('Position along the gradient, 0–1.'),
  color: HexColor,
  opacity: Unit.describe('Stop opacity (default 1).').optional(),
});

export const Gradient = named(
  z
    .strictObject({
      kind: z
        .enum(['linear', 'radial', 'angle', 'reflected', 'diamond'])
        .describe('Gradient shape (default linear).')
        .optional(),
      from: MPoint.describe('Start point (first stop).'),
      to: MPoint.describe('End point (last stop).'),
      stops: z.array(GradientStop).min(2).max(32),
    })
    .refine((g) => g.stops.every((st, i) => i === 0 || st.at >= (g.stops[i - 1]?.at ?? 0)), {
      message: 'gradient stops must be sorted by "at"',
      path: ['stops'],
    }),
  'Gradient',
);
named(GradientStop, 'GradientStop');

export const Transform = named(
  z
    .strictObject({
      at: MPoint.describe(
        'Where the layer center goes on the canvas (default: canvas center).',
      ).optional(),
      scale: z
        .union([
          z.number().min(0.001).max(100),
          z.tuple([z.number().min(0.001).max(100), z.number().min(0.001).max(100)]),
        ])
        .describe('Scale factor, or [x, y]. For image layers 1 = fit inside the canvas.')
        .optional(),
      rotate: Angle.describe('Rotation in degrees, clockwise.').optional(),
      skew: z
        .tuple([z.number().min(-89).max(89), z.number().min(-89).max(89)])
        .describe('Skew [x, y] in degrees.')
        .optional(),
      flip: z
        .strictObject({ horizontal: z.boolean().optional(), vertical: z.boolean().optional() })
        .optional(),
      corners: z
        .tuple([MPoint, MPoint, MPoint, MPoint])
        .describe(
          'Free Transform › Distort/Perspective: where the layer corners go (top-left, top-right, bottom-right, bottom-left). Overrides at/scale/rotate/skew.',
        )
        .optional(),
    })
    .describe('Free Transform. Applied in order: scale → skew → rotate → move to "at".'),
  'Transform',
);

const shadowEffect = z.strictObject({
  color: HexColor.optional(),
  opacity: Unit.optional(),
  blend: z.enum(LAYER_BLEND_MODES).optional(),
  angle: Angle.describe('Light angle in degrees (default 120).').optional(),
  distance: Length.describe('Offset, fraction of the canvas long edge.').optional(),
  size: Length.describe('Blur size, fraction of the canvas long edge.').optional(),
  spread: z.number().min(0).max(100).describe('Choke/spread in percent.').optional(),
});
const glowEffect = z.strictObject({
  color: HexColor.optional(),
  opacity: Unit.optional(),
  blend: z.enum(LAYER_BLEND_MODES).optional(),
  size: Length.optional(),
  spread: z.number().min(0).max(100).optional(),
});

export const LayerEffects = named(
  z
    .strictObject({
      dropShadow: shadowEffect.optional(),
      innerShadow: shadowEffect.optional(),
      outerGlow: glowEffect.optional(),
      innerGlow: glowEffect.optional(),
      stroke: z
        .strictObject({
          width: Length.describe('Stroke width, fraction of the canvas long edge.'),
          color: HexColor.optional(),
          gradient: Gradient.optional(),
          position: z.enum(['outside', 'inside', 'center']).optional(),
          opacity: Unit.optional(),
        })
        .optional(),
      colorOverlay: z
        .strictObject({
          color: HexColor,
          opacity: Unit.optional(),
          blend: z.enum(LAYER_BLEND_MODES).optional(),
        })
        .optional(),
      gradientOverlay: z
        .strictObject({
          gradient: Gradient,
          opacity: Unit.optional(),
          blend: z.enum(LAYER_BLEND_MODES).optional(),
        })
        .optional(),
      bevel: z
        .strictObject({
          style: z.enum(['inner', 'outer', 'emboss', 'pillow']).optional(),
          depth: z.number().min(1).max(1000).describe('Percent (default 100).').optional(),
          size: Length.optional(),
          angle: Angle.optional(),
          altitude: z.number().min(0).max(90).optional(),
        })
        .optional(),
    })
    .describe('Layer styles (Photoshop "fx").'),
  'LayerEffects',
);

const layerBase = {
  id: named(Id.describe('Stable, unique id (shared namespace with steps and retouch).'), 'LayerId'),
  name: z
    .string()
    .max(200)
    .describe('Display name (PSD layer name). Defaults to the id.')
    .optional(),
  opacity: Unit.describe('Layer opacity, 0–1 (default 1).').optional(),
  fill: Unit.describe(
    'Fill opacity: like opacity, but layer effects stay fully visible (default 1).',
  ).optional(),
  blend: z.enum(LAYER_BLEND_MODES).describe('Layer blend mode (default normal).').optional(),
  mask: Id.describe('Layer mask: name of a mask in "masks" (canvas space).').optional(),
  clip: z
    .boolean()
    .describe('Clipping mask: only show where the layer directly below is visible.')
    .optional(),
  enabled: z.boolean().describe('Set false to hide the layer without deleting it.').optional(),
  note: z.string().max(500).optional(),
};

const pixelLayer = {
  ...layerBase,
  transform: Transform.optional(),
  effects: LayerEffects.optional(),
  steps: z
    .array(Step)
    .describe('Adjustments applied to this layer only (smart filters / clipped adjustments).')
    .optional(),
};

const ImageLayer = z.strictObject({
  type: z.literal('image'),
  file: FilePath.describe('Image to place (relative to this file). Never modified.'),
  crop: NBox.describe('Use only this part of the placed image.').optional(),
  ...pixelLayer,
});

const TextLayer = z.strictObject({
  type: z.literal('text'),
  text: z.string().min(1).max(10000).describe('Text; "\n" starts a new line.'),
  font: z.string().min(1).describe('Font family, e.g. "Inter".'),
  fontFile: FilePath.describe(
    'Optional .ttf/.otf/.woff2 to use instead of an installed font.',
  ).optional(),
  weight: z.number().int().min(100).max(900).describe('100–900 (default 400).').optional(),
  italic: z.boolean().optional(),
  size: z.number().min(0.001).max(2).describe('Font size, fraction of the canvas long edge.'),
  color: HexColor.optional(),
  gradient: Gradient.describe('Fill the text with a gradient instead of a color.').optional(),
  align: z.enum(['left', 'center', 'right', 'justify']).optional(),
  tracking: z
    .number()
    .min(-1000)
    .max(10000)
    .describe('Letter spacing in 1/1000 em (Photoshop units).')
    .optional(),
  leading: z
    .number()
    .min(0.5)
    .max(5)
    .describe('Line height as a multiple of the size (default 1.2).')
    .optional(),
  caps: z.enum(['none', 'all-caps', 'small-caps']).optional(),
  vertical: z.boolean().describe('Vertical type.').optional(),
  box: NBox.describe(
    'Paragraph text: wrap inside this box. Omit for point text placed at transform.at.',
  ).optional(),
  path: z.array(PathNode).min(2).describe('Type on a path (pen-tool anchors).').optional(),
  ...pixelLayer,
});

const ShapeGeometry = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('rectangle'),
    box: NBox,
    radius: Length.describe('Corner radius.').optional(),
  }),
  z.strictObject({ kind: z.literal('ellipse'), box: NBox }),
  z.strictObject({
    kind: z.literal('polygon'),
    center: MPoint,
    radius: Length,
    sides: z.number().int().min(3).max(100),
    star: z
      .number()
      .min(1)
      .max(99)
      .describe('Star indent in percent (omit for a plain polygon).')
      .optional(),
    rotate: Angle.optional(),
  }),
  z.strictObject({ kind: z.literal('line'), from: MPoint, to: MPoint }),
  z.strictObject({ kind: z.literal('path'), nodes: z.array(PathNode).min(2) }),
]);

const ShapeLayer = z
  .strictObject({
    type: z.literal('shape'),
    shape: named(ShapeGeometry, 'ShapeGeometry'),
    color: HexColor.describe('Fill color.').optional(),
    gradient: Gradient.describe('Fill gradient.').optional(),
    stroke: z
      .strictObject({
        width: Length,
        color: HexColor.optional(),
        position: z.enum(['inside', 'center', 'outside']).optional(),
        dash: z.array(Length).max(8).optional(),
        cap: z.enum(['butt', 'round', 'square']).optional(),
        join: z.enum(['miter', 'round', 'bevel']).optional(),
      })
      .optional(),
    ...pixelLayer,
  })
  .refine((l) => l.color !== undefined || l.gradient !== undefined || l.stroke !== undefined, {
    message: 'a shape needs "color", "gradient" or "stroke" to be visible',
  });

const FillLayer = z
  .strictObject({
    type: z.literal('fill'),
    color: HexColor.optional(),
    gradient: Gradient.optional(),
    pattern: z
      .strictObject({
        file: FilePath,
        scale: z.number().min(0.01).max(100).optional(),
        angle: Angle.optional(),
      })
      .optional(),
    ...layerBase,
    effects: LayerEffects.optional(),
  })
  .refine((l) => [l.color, l.gradient, l.pattern].filter((v) => v !== undefined).length === 1, {
    message: 'a fill layer needs exactly one of "color", "gradient" or "pattern"',
  });

const AdjustmentLayer = z.strictObject({
  type: z.literal('adjustment'),
  steps: z
    .array(Step)
    .min(1)
    .describe('Adjustments applied to everything below this layer (in this group).'),
  ...layerBase,
});

type LayerInput =
  | z.input<typeof ImageLayer>
  | z.input<typeof TextLayer>
  | z.input<typeof ShapeLayer>
  | z.input<typeof FillLayer>
  | z.input<typeof AdjustmentLayer>
  | (Omit<z.input<typeof ImageLayer>, 'type' | 'file' | 'crop' | 'blend'> & {
      type: 'group';
      layers: LayerInput[];
      blend?: (typeof LAYER_BLEND_MODES)[number] | 'pass-through';
    });

const GroupLayer: z.ZodType<Extract<LayerInput, { type: 'group' }>> = z.strictObject({
  type: z.literal('group'),
  layers: z.array(z.lazy(() => Layer)).describe('Child layers, bottom → top.'),
  ...pixelLayer,
  blend: z
    .enum([...LAYER_BLEND_MODES, 'pass-through'])
    .describe('Group blend mode (default pass-through: children blend with what is below).')
    .optional(),
});

export const LAYER_SCHEMAS = {
  image: ImageLayer,
  text: TextLayer,
  shape: ShapeLayer,
  fill: FillLayer,
  adjustment: AdjustmentLayer,
  group: GroupLayer,
} as const;

for (const [type, schema] of Object.entries(LAYER_SCHEMAS)) named(schema, `${pascal(type)}Layer`);

export type LayerType = keyof typeof LAYER_SCHEMAS;
export const LAYER_TYPES = Object.keys(LAYER_SCHEMAS) as LayerType[];

export const Layer: z.ZodType<LayerInput> = named(
  z.union([ImageLayer, TextLayer, ShapeLayer, FillLayer, AdjustmentLayer, GroupLayer]),
  'Layer',
);

// ---------------------------------------------------------------------------
// Geometry (applied after all steps)
// ---------------------------------------------------------------------------

export const Geometry = z
  .strictObject({
    rotate: z
      .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
      .describe('Clockwise rotation in 90° steps, applied first.')
      .optional(),
    flip: z
      .strictObject({ horizontal: z.boolean().optional(), vertical: z.boolean().optional() })
      .optional(),
    perspective: z
      .strictObject({
        vertical: slider(
          'Keystone: positive tilts the top away (fixes converging verticals).',
        ).optional(),
        horizontal: slider('Keystone left/right.').optional(),
        scale: z
          .number()
          .min(50)
          .max(150)
          .describe('Scale after correction, in percent (default 100).')
          .optional(),
      })
      .describe('Perspective (upright) correction, applied after rotate/flip, before straighten.')
      .optional(),
    straighten: z
      .number()
      .min(-45)
      .max(45)
      .describe(
        'Fine rotation in degrees (positive = clockwise). The image is auto-cropped to remove empty corners.',
      )
      .optional(),
    crop: z
      .strictObject({
        box: NBox.describe(
          'Crop box, normalized to the frame AFTER rotate/flip/perspective/straighten.',
        ).optional(),
        aspect: z
          .string()
          .regex(/^\d+(\.\d+)?:\d+(\.\d+)?$/, 'must look like "4:5" or "16:9"')
          .describe('Force this aspect ratio: the largest such crop centered inside the box.')
          .optional(),
      })
      .refine((c) => c.box !== undefined || c.aspect !== undefined, {
        message: 'crop needs a "box", an "aspect", or both',
      })
      .optional(),
  })
  .describe(
    'Non-destructive geometry applied after all steps. Mask coordinates always stay in source space.',
  );

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export const EXPORT_FORMATS = ['jpg', 'png', 'webp', 'avif', 'tiff', 'psd'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_PRESETS = {
  'instagram-4x5': {
    width: 1080,
    height: 1350,
    fit: 'cover',
    description: '1080×1350 feed portrait',
  },
  'instagram-1x1': {
    width: 1080,
    height: 1080,
    fit: 'cover',
    description: '1080×1080 feed square',
  },
  'story-9x16': { width: 1080, height: 1920, fit: 'cover', description: '1080×1920 story/reel' },
  'web-2000': { longEdge: 2000, fit: 'inside', description: '2000 px long edge for the web' },
  'print-300dpi': { dpi: 300, fit: 'none', description: 'Full resolution, tagged 300 dpi' },
} as const;
export type ExportPreset = keyof typeof EXPORT_PRESETS;

export const OUTPUT_MEDIA = ['screen', 'matte', 'glossy'] as const;

const QUALITY_FORMATS: readonly ExportFormat[] = ['jpg', 'webp', 'avif'];
const SIXTEEN_BIT_FORMATS: readonly ExportFormat[] = ['png', 'tiff', 'psd'];

export const Export = z
  .strictObject({
    format: z.enum(EXPORT_FORMATS),
    preset: z
      .enum(Object.keys(EXPORT_PRESETS) as [ExportPreset, ...ExportPreset[]])
      .describe('Named size/crop preset. Explicit "resize" or "dpi" override it.')
      .optional(),
    quality: z.number().int().min(1).max(100).describe('jpg/webp/avif only.').optional(),
    bitDepth: z
      .union([z.literal(8), z.literal(16)])
      .describe('16 is allowed for png, tiff and psd (default 8).')
      .optional(),
    colorSpace: z
      .enum(['srgb', 'display-p3', 'adobe-rgb', 'rec2020'])
      .describe('Output color space; the ICC profile is embedded (default srgb).')
      .optional(),
    resize: z
      .strictObject({
        longEdge: z.number().int().positive().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        fit: z
          .enum(['inside', 'cover'])
          .describe('inside = fit within, cover = fill and crop (default inside).')
          .optional(),
      })
      .refine((r) => r.longEdge ?? r.width ?? r.height, {
        message: 'resize needs "longEdge", "width" or "height"',
      })
      .optional(),
    dpi: z.number().int().min(1).max(4800).optional(),
    sharpen: z
      .union([
        z.enum(OUTPUT_MEDIA),
        z.strictObject({
          medium: z.enum(OUTPUT_MEDIA),
          amount: z.enum(['low', 'standard', 'high']).describe('Default standard.').optional(),
        }),
      ])
      .describe(
        'Output sharpening for the medium, applied after resizing: "screen", "matte" or "glossy" print.',
      )
      .optional(),
    layered: z.boolean().describe('psd only: one layer per step, masks as layer masks.').optional(),
    metadata: z
      .enum(['all', 'copyright', 'none'])
      .describe(
        'EXIF/IPTC to keep. "copyright" keeps author/copyright, drops GPS and camera data (default).',
      )
      .optional(),
    filename: z
      .string()
      .min(1)
      .describe(
        'Output name template. Tokens: {name} {preset} {format} {ext}. Default "{name}.{ext}" or "{name}-{preset}.{ext}".',
      )
      .optional(),
  })
  .superRefine((e, ctx) => {
    if (e.quality !== undefined && !QUALITY_FORMATS.includes(e.format)) {
      ctx.addIssue({
        code: 'custom',
        path: ['quality'],
        message: `"quality" applies only to ${QUALITY_FORMATS.join(', ')}; remove it for ${e.format}`,
      });
    }
    if (e.bitDepth === 16 && !SIXTEEN_BIT_FORMATS.includes(e.format)) {
      ctx.addIssue({
        code: 'custom',
        path: ['bitDepth'],
        message: `16-bit output is supported for ${SIXTEEN_BIT_FORMATS.join(', ')}, not ${e.format}`,
      });
    }
    if (e.layered !== undefined && e.format !== 'psd') {
      ctx.addIssue({ code: 'custom', path: ['layered'], message: '"layered" applies only to psd' });
    }
  });

named(Geometry, 'Geometry');
named(Export, 'Export');
named(Region, 'Region');

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

const documentBase = {
  $schema: z
    .string()
    .describe('Optional JSON Schema URL/path for editor autocompletion.')
    .optional(),
  version: z.literal(SCHEMA_VERSION).describe('Edit-file schema version.'),
  extends: z
    .string()
    .min(1)
    .describe('Path to a look (or edit) file to inherit masks, steps, geometry and exports from.')
    .optional(),
  meta: z
    .strictObject({
      title: z.string().max(200).optional(),
      description: z.string().max(2000).optional(),
    })
    .optional(),
  masks: z.record(Id, Mask).describe('Named masks referenced by steps.').optional(),
  retouch: z
    .array(RetouchStep)
    .describe(
      'Cleanup (heal, clone, object removal, generative fill), applied in order to the SOURCE image before any steps. Tone/color changes never re-run it.',
    )
    .optional(),
  steps: z
    .array(Step)
    .describe('Ordered adjustments: global tone → color → local → finishing.')
    .optional(),
  layers: z
    .array(Layer)
    .describe(
      'Photoshop-style layers composited bottom → top over the edited photo, after steps and before geometry: image, text, shape, fill, adjustment and group layers.',
    )
    .optional(),
  geometry: Geometry.optional(),
  exports: z.array(Export).optional(),
};

export const EditFile = z
  .strictObject({
    kind: z.literal('edit').describe('An edit of one source image (default).').optional(),
    source: z.string().min(1).describe('Source image path, relative to this file. Never modified.'),
    sourceHash: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/, 'must be "sha256:" followed by 64 lowercase hex characters')
      .describe('Optional hash of the source; validation warns if the file changed.')
      .optional(),
    ...documentBase,
  })
  .describe('openretouch edit file');

export const LookFile = z
  .strictObject({
    kind: z
      .literal('look')
      .describe('A reusable look without a source image, for "extends" and batch.'),
    ...documentBase,
  })
  .describe('openretouch look file');

/** Union used for JSON Schema export. Runtime validation dispatches on `kind` for clearer errors. */
export const EditDocument = z.union([EditFile, LookFile]);

export type Mask = z.infer<typeof Mask>;
export type Step = z.infer<typeof Step>;
export type RetouchStep = z.infer<typeof RetouchStep>;
export type Region = z.infer<typeof Region>;
export type Geometry = z.infer<typeof Geometry>;
export type Layer = LayerInput;
export type Export = z.infer<typeof Export>;
export type EditFile = z.infer<typeof EditFile>;
export type LookFile = z.infer<typeof LookFile>;
export type EditDocument = EditFile | LookFile;
