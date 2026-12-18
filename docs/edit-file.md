# Edit-file reference (schema v1)

The Zod schema in [`packages/schema/src/schema.ts`](../packages/schema/src/schema.ts) is the source of
truth; the JSON Schema [`edit.v1.schema.json`](../packages/schema/edit.v1.schema.json) is generated from
it for editor autocompletion. **For errors, always use `openretouch validate`**: the JSON Schema cannot
express cross-field rules and reports unions badly (hundreds of errors for one typo).

Agents: `openretouch schema --list` lists every op and mask type; `openretouch schema <name>` prints a
small schema for one of them (e.g. `exposure`, `heal`, `mask:radial`, `geometry`, `export`).

## Conventions

| Thing             | Rule                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coordinates       | Normalized `[x, y]`, origin top-left, relative to the **source** image (before geometry).                                                                      |
| Mask geometry     | Gradient points, radial centers, polygon, pen-path and brush points may lie **outside the frame** (−1…2), e.g. a graduated filter that starts above the image. |
| Boxes and regions | `[x0, y0, x1, y1]` and retouch shapes stay inside the frame (0–1), `x0 < x1`, `y0 < y1`.                                                                       |
| Lengths           | Fractions of the source image's **long edge** (feather, brush size, clarity radius). Exception: `sharpen.radius` is in full-resolution pixels.                 |
| Sliders           | −100…100, `0` = no change (Lightroom/ACR vocabulary).                                                                                                          |
| Ids               | Lowercase, start with a letter, `a-z 0-9 - _`. Unique across `retouch`, `steps` and `layers` (including layer steps).                                          |
| Strictness        | Unknown keys are errors (typos never silently do nothing).                                                                                                     |
| Paths             | `source`, `extends`, `lut.file` and layer files are relative to the file that declares them, and must stay inside the [project root](#path-policy).            |

## Render order

```
source ─► retouch (cleanup) ─► steps (tone → color → local → finishing) ─► layers (bottom → top) ─► geometry ─► export (resize, output sharpening, color space)
```

## Document

| Field        | Type                       | Notes                                                                  |
| ------------ | -------------------------- | ---------------------------------------------------------------------- |
| `version`    | `1`                        | Required. Older versions are [migrated](#versions-and-migrations).     |
| `kind`       | `"edit"` \| `"look"`       | Default `"edit"`. Looks have no `source`.                              |
| `source`     | string                     | Edits only. Never modified.                                            |
| `sourceHash` | `"sha256:…"`               | Optional. `validate` warns if the image changed.                       |
| `extends`    | string                     | Inherit from a look/edit. See [merge rules](#extends).                 |
| `meta`       | `{ title?, description? }` | Free text.                                                             |
| `masks`      | `{ name: Mask }`           | Named masks referenced by steps and retouch regions.                   |
| `retouch`    | `RetouchStep[]`            | Cleanup applied to the **source** before any steps.                    |
| `steps`      | `Step[]`                   | Adjustments, applied in order.                                         |
| `layers`     | `Layer[]`                  | Composited over the edited photo, bottom → top. See [Layers](#layers). |
| `geometry`   | `Geometry`                 | Applied after all steps.                                               |
| `exports`    | `Export[]`                 | Output files.                                                          |

## Masks

Common fields on every mask: `invert` (bool), `density` (0–1 max strength) and `refine`
(Photoshop's Select and Mask, see [Refine edge](#refine-edge-select-and-mask)).

| `type`            | Fields                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linear-gradient` | `from` (fully on), `to` (fully off); either may be outside the frame                                                                                                        |
| `radial`          | `center` (may be off-canvas), `radius` (fraction of long edge), `aspect?`, `rotation?` (deg), `feather?` (fraction of radius, default 0.5)                                  |
| `polygon`         | `points` (≥ 3)                                                                                                                                                              |
| `path`            | Pen tool: `nodes: [{ at, in?, out?, smooth?, corner? }]`, `curvature?`, `components?` (path operations), `snap?` (magnetic). See [Pen-tool paths](#pen-tool-paths).         |
| `brush`           | `strokes: [{ points, size, hardness?, erase? }]`                                                                                                                            |
| `magic-wand`      | Magic Wand: `points: [{ at, mode?: add\|subtract\|intersect }]`, `tolerance?` (0–255, default 32), `contiguous?` (default true), `sampleSize?` (`point`, `3x3` … `101x101`) |
| `quick-selection` | Quick Selection: `strokes` (brush strokes; `erase: true` subtracts), grows to the nearest image edges; `enhanceEdge?`                                                       |
| `luminance-range` | `range: [low, high]` (perceptual 0–1), `softness?`                                                                                                                          |
| `color-range`     | `color` (`#rrggbb`), `tolerance?` (ΔE2000, default 15), `softness?`                                                                                                         |
| `ai-subject`      | `provider?`, `model?`: main subject (person, product, animal)                                                                                                               |
| `ai-segment`      | `prompt: { box?, points?: [{ at, label: include\|exclude }] }`, `provider?`, `model?`                                                                                       |
| `combine`         | `op: add\|subtract\|intersect`, `masks: [names…]` (no cycles)                                                                                                               |

## Pen-tool paths

`"type": "path"` is Photoshop's Pen tool as data, for precise cut-outs (a person, a product, a
window). Polygons are fine for straight edges; paths follow curves with few points.

```json
"subject": {
  "type": "path",
  "nodes": [
    { "at": [0.55, 0.44] },
    { "at": [0.62, 0.43], "out": [0.67, 0.44], "smooth": true },
    { "at": [0.70, 0.55], "in": [0.71, 0.48] },
    { "at": [0.60, 1.0] }
  ],
  "components": [
    { "op": "subtract", "nodes": [{ "at": [0.61, 0.8] }, { "at": [0.64, 0.8] }, { "at": [0.63, 1.0] }] }
  ],
  "snap": { "width": 0.006, "contrast": 15 },
  "refine": { "radius": 0.003, "decontaminate": 60, "feather": 0.001 }
}
```

**Anchor points** work like Photoshop's:

| Point               | In the file                             | Behavior                                                                                                                                    |
| ------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Corner point        | no `in`/`out`                           | Sharp corner, straight segments.                                                                                                            |
| Corner with handles | `in` and/or `out`, no `smooth`          | Curves on each side move independently (Convert Point tool, dragging one handle).                                                           |
| Smooth point        | `smooth: true` with `out` (and/or `in`) | Handles stay on one line through the anchor. A missing handle mirrors the other; an `in` off the line is turned onto it (`validate` warns). |

- `in`/`out` are the direction points you would drag: absolute positions, not offsets.
- A segment is a cubic Bézier from one anchor's `out` to the next anchor's `in` (a missing handle
  falls back to its anchor, which gives a straight side).
- Mask paths close automatically. Anchors may lie outside the frame (−1…2).

**Curvature Pen** (`"curvature": true`): give only anchors; anchors without handles get smooth
curves computed through them. Mark sharp anchors with `"corner": true` (Photoshop: double-click
an anchor). Explicit handles still win.

**Path components and path operations** (`components`): more outlines in the same path, applied
in order with Photoshop's path operations:

| `op`        | Photoshop                  | Result                                               |
| ----------- | -------------------------- | ---------------------------------------------------- |
| `combine`   | Combine Shapes             | adds the area                                        |
| `subtract`  | Subtract Front Shape       | cuts a hole (gap between legs, between arm and body) |
| `intersect` | Intersect Shape Areas      | keeps only the overlap                               |
| `exclude`   | Exclude Overlapping Shapes | removes the overlap                                  |

**Magnetic snapping** (`snap`, Magnetic Lasso / magnetic Freeform Pen): the outline is moved to
the strongest image edge within `width` (fraction of the long edge; Photoshop 1–256 px). Edges
weaker than `contrast` (1–100 %, default 10) keep the drawn outline. Trace roughly within the
width and the mask lands exactly on the edge.

Paths fit one image, so `validate` warns when one is in a look.

## Refine edge (Select and Mask)

`refine` on any mask, applied in this order:

| Field           | Photoshop                     | Range / unit                                                        |
| --------------- | ----------------------------- | ------------------------------------------------------------------- |
| `antiAlias`     | Anti-aliased                  | bool, default true                                                  |
| `radius`        | Edge Detection › Radius       | fraction of long edge (≤ 0.1); edge band re-computed from the image |
| `smartRadius`   | Edge Detection › Smart Radius | bool                                                                |
| `mode`          | Color Aware / Object Aware    | `color-aware` (default), `object-aware` (hair, busy backgrounds)    |
| `smooth`        | Global › Smooth               | 0–1                                                                 |
| `contrast`      | Global › Contrast             | 0–100 %                                                             |
| `expand`        | Global › Shift Edge           | −0.25…0.25 of long edge                                             |
| `feather`       | Global › Feather              | 0–0.5 of long edge                                                  |
| `decontaminate` | Output › Decontaminate Colors | 0–100 %; removes background color fringes (halos)                   |

`invert` is applied after all of these, so a positive `expand` always grows the subject you
selected, even when the step uses the inverted (background) side. `density` scales the result last.

Masks are computed from the image after retouch and before any step, so a tone or color change
never moves a selection. With `decontaminate`, a masked step is applied to the subject's estimated
colors only, so background color showing through soft edges never gets the subject's adjustment.

For a clean cut-out against a changed background: trace with `snap`, then
`"refine": { "radius": 0.003, "contrast": 20, "decontaminate": 60 }`.

## Retouch (cleanup)

Retouch operations always run on the **source image**, before any step, in the order listed, no matter
where you edit tone or color. This is how a retoucher works (clean the plate, then grade), it keeps
AI results stable (generative results are cached by source hash + region + parameters, so changing a
curve never re-runs or changes them), and it maps to PSD retouch layers sitting directly above the
base layer.

Common fields: `id`, `opacity?`, `enabled?`, `note?`. No `mask` or `blend`: `region` selects the area.

| `op`              | Fields                                                                |
| ----------------- | --------------------------------------------------------------------- |
| `heal`            | `region` (source texture found automatically)                         |
| `clone`           | `region`, `offset: [dx, dy]` (normalized, to the clone source)        |
| `inpaint`         | `region`, `provider?`, `model?`, `seed?` (AI object removal)          |
| `generative-fill` | `region`, `prompt`, `negativePrompt?`, `provider?`, `model?`, `seed?` |

`inpaint` and `generative-fill` need a model provider (Phase 6). Until then `render` and `export`
skip them with a `not_implemented` warning and leave the region as it is.

`region` is a mask name or an inline shape: `{ "type": "box", "box": [...] }`,
`{ "type": "polygon", "points": [...] }`, `{ "type": "path", "nodes": [...] }` (pen tool), or `{ "type": "brush", "strokes": [...] }`.

Generative results are recorded in a sidecar `<edit>.lock.json` (provider, model version, seed, input
hashes) and cached, so re-rendering is deterministic until you ask to regenerate.

## Steps

Common fields on every step: `id` (required), `mask?` (mask name), `opacity?` (0–1),
`blend?`, `enabled?` (default true), `note?` (why, for humans and agents).

`blend`: `normal` (default), `luminosity` (tone only: no hue/saturation shift; use it for curves and
contrast), `color` (color only, tone unchanged), `multiply`, `screen`, `overlay`, `soft-light`.
These map to PSD layer blend modes.

| `op`                 | Fields                                                                                                                                            | Domain     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `exposure`           | `ev` (−5…5 stops)                                                                                                                                 | linear     |
| `contrast`           | `amount`                                                                                                                                          | perceptual |
| `highlights-shadows` | `highlights?`, `shadows?`                                                                                                                         | perceptual |
| `whites-blacks`      | `whites?`, `blacks?`                                                                                                                              | perceptual |
| `levels`             | `channel?` (rgb\|r\|g\|b), `inputBlack?`, `inputWhite?`, `gamma?` (0.1–10), `outputBlack?`, `outputWhite?`                                        | perceptual |
| `curves`             | `rgb?`, `r?`, `g?`, `b?`: `[[in, out], …]`, 2–16 points, inputs strictly increasing                                                               | perceptual |
| `white-balance`      | `temperature?` (+ warmer), `tint?` (+ magenta), `neutral?` (box that should be gray). The exact slider-to-mired mapping is defined in Phase 1.    | linear     |
| `hsl`                | `ranges: { red\|orange\|yellow\|green\|aqua\|blue\|purple\|magenta: { hue?, saturation?, luminance? } }`                                          | perceptual |
| `vibrance`           | `vibrance?` (protects skin/saturated colors), `saturation?`                                                                                       | perceptual |
| `color-grade`        | `shadows?`, `midtones?`, `highlights?`, `global?`: `{ hue (0–360), saturation (0–100), luminance? }`; `blending?` (0–100, default 50), `balance?` | perceptual |
| `lut`                | `file` (`.cube`); strength via `opacity`                                                                                                          | perceptual |
| `vignette`           | `amount`, `midpoint?`, `roundness?`, `feather?`                                                                                                   | linear     |
| `clarity`            | `amount`, `radius?` (fraction of long edge, default 0.01)                                                                                         | perceptual |
| `texture`            | `amount` (finer than clarity; negative smooths skin and keeps pores)                                                                              | perceptual |
| `dehaze`             | `amount` (+ removes haze, − adds glow)                                                                                                            | linear     |
| `sharpen`            | `amount` (0–500 %), `radius?` (full-res px, 0.1–5), `threshold?`: creative/capture sharpening; output sharpening belongs on exports               | perceptual |
| `noise-reduction`    | `luminance?`, `color?`, `detail?` (0–100)                                                                                                         | perceptual |
| `grain`              | `amount`, `size?`, `roughness?`, `seed?`                                                                                                          | perceptual |
| `fill`               | `color` (`#rrggbb`); use with a mask                                                                                                              | linear     |

## Layers

Photoshop-style layers, composited bottom → top over the edited photo (after `steps`, before
`geometry`). The canvas is the source image frame, so positions use the same normalized coordinates
as masks, and lengths are fractions of the canvas long edge. Look up one type with
`openretouch schema layer:<type>`.

| Type         | Photoshop equivalent                              | Fields                                                                                                                                                    |
| ------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`      | Placed image / smart object                       | `file`, `crop?`                                                                                                                                           |
| `text`       | Type tool (point, paragraph, type on path)        | `text`, `font`, `size`, `fontFile?`, `weight?`, `italic?`, `color?`/`gradient?`, `align?`, `tracking?`, `leading?`, `caps?`, `vertical?`, `box?`, `path?` |
| `shape`      | Rectangle, Ellipse, Polygon/Star, Line, Pen shape | `shape` (`rectangle`, `ellipse`, `polygon`, `line`, `path`), `color?`, `gradient?`, `stroke?` (one of the three is required)                              |
| `fill`       | Solid color / Gradient / Pattern fill layer       | exactly one of `color`, `gradient`, `pattern`                                                                                                             |
| `adjustment` | Adjustment layer                                  | `steps` (any step ops); affects everything below it in its stack                                                                                          |
| `group`      | Group (folder)                                    | `layers`; `blend` defaults to `pass-through`                                                                                                              |

Every layer has `id`, `name?`, `opacity?`, `fill?` (fill opacity; effects stay visible), `blend?`,
`mask?` (a named mask, used as the layer mask), `clip?` (clipping mask: show only where the layer
directly below is visible), `enabled?` and `note?`. All types except `fill` and `adjustment` also
take `transform`, `effects` and their own `steps` (smart filters, applied to that layer only).

**Blend modes** for layers are Photoshop's full set: `normal`, `dissolve`, `darken`, `multiply`,
`color-burn`, `linear-burn`, `darker-color`, `lighten`, `screen`, `color-dodge`, `linear-dodge`,
`lighter-color`, `overlay`, `soft-light`, `hard-light`, `vivid-light`, `linear-light`, `pin-light`,
`hard-mix`, `difference`, `exclusion`, `subtract`, `divide`, `hue`, `saturation`, `color`,
`luminosity`, plus `pass-through` for groups.

**`transform`** (Free Transform): `at` (where the layer center goes), `scale` (number or `[x, y]`;
for image layers 1 = fit inside the canvas), `rotate` (degrees, clockwise), `skew` (`[x, y]`
degrees), `flip` (`horizontal`, `vertical`), or `corners` (four points: Distort/Perspective, which
overrides the rest).

**`effects`** (layer styles): `dropShadow`, `innerShadow` (`color`, `opacity`, `blend`, `angle`,
`distance`, `size`, `spread`), `outerGlow`, `innerGlow`, `stroke` (`width`, `color` or `gradient`,
`position`), `colorOverlay`, `gradientOverlay`, `bevel` (`style`, `depth`, `size`, `angle`,
`altitude`).

**`Gradient`**: `{ kind?, from, to, stops: [{ at, color, opacity? }] }` with `kind` one of
`linear` (default), `radial`, `angle`, `reflected`, `diamond`. Stops must be sorted by `at`.

```json
"layers": [
  { "id": "sky", "type": "image", "file": "sky.jpg", "mask": "background", "blend": "multiply" },
  {
    "id": "title", "type": "text", "text": "GOLDEN HOUR", "font": "Inter", "weight": 800,
    "size": 0.08, "color": "#ffffff", "transform": { "at": [0.5, 0.12] },
    "effects": { "dropShadow": { "opacity": 0.6, "distance": 0.004, "size": 0.01 } }
  }
]
```

Validation adds `unknown_layer_type` (with a "did you mean" hint), `clip_without_base` (warning:
a clipping layer at the bottom of its stack) and reports hidden layers as `disabled_step`
warnings. Issues inside a layer carry `layerId` (and `stepId` for a layer's steps).

## Geometry

Applied after all steps, in this order: `rotate` (0\|90\|180\|270) → `flip` `{ horizontal?, vertical? }`
→ `perspective { vertical?, horizontal?, scale? }` (upright/keystone correction for converging lines)
→ `straighten` (−45…45°, auto-crops empty corners) → `crop { box?, aspect? }`. The crop box is
normalized to the frame **after** the earlier operations; with `aspect` (e.g. `"4:5"`) the largest crop
of that ratio centered in the box is used. Masks always stay in source space.

## Exports

| Field        | Notes                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`     | `jpg` `png` `webp` `avif` `tiff` `psd`                                                                                                                 |
| `preset`     | `instagram-4x5` (1080×1350), `instagram-1x1` (1080×1080), `story-9x16` (1080×1920), `web-2000` (2000 px long edge), `print-300dpi` (full res, 300 dpi) |
| `quality`    | 1–100; jpg/webp/avif only                                                                                                                              |
| `bitDepth`   | `8` or `16`; 16 for png/tiff/psd only                                                                                                                  |
| `colorSpace` | `srgb` (default), `display-p3`, `adobe-rgb`, `rec2020`; ICC embedded                                                                                   |
| `resize`     | `{ longEdge?, width?, height?, fit?: inside\|cover }`; overrides the preset size                                                                       |
| `dpi`        | 1–4800                                                                                                                                                 |
| `sharpen`    | Output sharpening for the medium, after resizing: `"screen"`, `"matte"`, `"glossy"`, or `{ medium, amount?: low\|standard\|high }`                     |
| `layered`    | psd only: base, retouch layers, one layer per step, masks as layer masks                                                                               |
| `metadata`   | `all`, `copyright` (default: keeps author/copyright, drops GPS/camera), `none`                                                                         |
| `filename`   | Template with `{name}` `{preset}` `{format}` `{ext}`                                                                                                   |

## Extends

`"extends": "looks/warm-film.json"` loads that file first, then merges:

- **steps**, **retouch** and **layers**: an item with the same `id` **replaces** the inherited one in place; new ids
  are appended (layers are matched at the top level of the stack). To make an inherited step weaker, redefine it with the same id and a lower `opacity`.
- **masks**: merged by name; the child wins.
- **geometry**, **exports**, **meta**: inherited only if the child omits them.
- Chains are allowed (look → look → edit); cycles are errors.

## Path policy

Every file an edit references (`source`, `extends`, LUTs) must resolve inside the **project root**,
symlinks included, so a shared or downloaded edit file cannot read arbitrary files. The root is the
current directory (or the edit file's directory when it lives outside the current directory); set it
with `--root <dir>`. `--allow-outside-root` disables the check for files you trust. The check runs even
with `--no-check-files`.

## Versions and migrations

Every file declares `version`. The loader upgrades older files in memory (warning `outdated_version`)
and `openretouch migrate <file> [--write]` rewrites them. Files from a newer openretouch fail with
`unsupported_version`. Adding optional fields or new ops does not bump the version; changing the
meaning of an existing field does, together with a migration in `packages/schema/src/migrate.ts`.

## Validation output

```json
{
  "ok": false,
  "file": "examples/broken.json",
  "errors": [
    {
      "severity": "error",
      "code": "wrong_list",
      "path": "steps[4].op",
      "stepId": "remove-bin",
      "message": "\"inpaint\" belongs in \"retouch\", not \"steps\"",
      "hint": "Move this entry to the top-level \"retouch\" array: …"
    }
  ],
  "warnings": []
}
```

`stepId` / `maskName` identify the step or mask even when array positions shift (e.g. after `extends`
merged two files): prefer them over the index in `path`.

Error codes: `invalid_json`, `not_an_object`, `unknown_kind`, `schema`, `unknown_field`, `unknown_op`,
`wrong_list`, `unknown_mask_type`, `unknown_mask`, `duplicate_id`, `mask_cycle`, `file_not_found`,
`path_outside_root`, `unsupported_version`, `extends_cycle`.
Warning codes: `outdated_version`, `source_hash_mismatch`, `unused_mask`, `no_effect`, `disabled_step`,
`no_exports`, `image_specific_in_look`. Schema errors and reference errors are reported together so an
agent can fix a file in one pass.
