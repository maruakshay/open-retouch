# Photoshop parity map

Goal: everything a retoucher does in Photoshop, done from the CLI as a declarative edit file that
an agent writes, validates, renders and checks. This maps every Photoshop tool and menu feature to
openretouch.

Photoshop is a trademark of Adobe. openretouch is not affiliated with Adobe; the names below are
only used to say which workflow each feature replaces.

**Status:** ✅ in the schema today (renders from Phase 1+) · 🗓 planned in the roadmap · ➕ needs a
schema addition · 🚫 not applicable to a CLI.

**How interactive tools become data:** a tool you drag in Photoshop becomes an op plus a mask. A
brush stroke is a `brush` mask; a lasso is a `polygon` or `path`; "paint with Dodge" is `exposure`
with a brush mask.

## Toolbar

| Photoshop tool                                     | openretouch                                                          | Status |
| -------------------------------------------------- | -------------------------------------------------------------------- | ------ |
| Move                                               | Layer `transform`                                                    | ✅     |
| Artboard                                           | Multiple exports with `crop`/`resize` presets                        | ✅     |
| Rectangular / Elliptical Marquee                   | `polygon` / `radial` mask (`feather` 0 for a hard edge)              | ✅     |
| Lasso / Polygonal Lasso                            | `polygon` mask                                                       | ✅     |
| Magnetic Lasso                                     | `path` mask + `snap` (width, contrast)                               | ✅     |
| Object Selection / Select Subject                  | `ai-subject`, `ai-segment` (box or points)                           | ✅ 🗓 5 |
| Quick Selection / Magic Wand                       | `quick-selection` / `magic-wand` (tolerance, contiguous)             | ✅     |
| Select and Mask (refine edge, hair)                | `refine` (radius, smart radius, contrast, shift edge, decontaminate) | ✅     |
| Crop / Perspective Crop                            | `geometry.crop`, `geometry.perspective`                              | ✅     |
| Eyedropper / Color Sampler                         | `openretouch inspect --sample x,y`                                   | 🗓 2    |
| Ruler (straighten)                                 | `geometry.straighten`                                                | ✅     |
| Spot Healing / Healing Brush / Patch               | `retouch: heal`                                                      | ✅ 🗓 6 |
| Remove tool / Content-Aware Fill                   | `retouch: inpaint`                                                   | ✅ 🗓 6 |
| Content-Aware Move                                 | `retouch: move` (region + offset, fills the hole)                    | ➕     |
| Red Eye                                            | `retouch: red-eye`                                                   | ➕     |
| Clone Stamp                                        | `retouch: clone`                                                     | ✅     |
| Pattern Stamp                                      | `fill` with `pattern`                                                | ➕     |
| Brush / Pencil                                     | `paint` op: color + `brush` mask                                     | ➕     |
| Color Replacement                                  | `fill` with `blend: color` + mask                                    | ✅     |
| Mixer Brush / Smudge                               | `smudge` along brush strokes                                         | ➕     |
| History Brush                                      | Mask a step (`mask` on any step)                                     | ✅     |
| Eraser / Background Eraser / Magic Eraser          | Layer mask / `remove-background` export (alpha)                      | ✅ 🗓   |
| Gradient                                           | `fill` with `gradient` (linear, radial, angle)                       | ➕     |
| Paint Bucket                                       | `fill` + `color-range` mask                                          | ✅     |
| Blur / Sharpen tool                                | `blur` op / `sharpen` + brush mask                                   | ➕ ✅  |
| Dodge / Burn                                       | `exposure` + brush mask (`blend: soft-light` for classic D&B)        | ✅     |
| Sponge                                             | `vibrance` + brush mask                                              | ✅     |
| Pen / Curvature Pen / Freeform Pen (magnetic)      | `path` mask: corner/smooth anchors, `curvature`, `snap`              | ✅     |
| Path Selection / Direct Selection / anchor tools   | Edit `nodes`; path components with path operations                   | ✅     |
| Type (horizontal/vertical, type mask)              | `text` layer (font, size, tracking, color, path)                     | ✅     |
| Shapes (rectangle, ellipse, polygon, line, custom) | `shape` layer (vector, fill, stroke)                                 | ✅     |
| Frame                                              | Image layer clipped to a shape                                       | ✅     |
| Hand / Zoom / Rotate View                          | View-only (`render --proxy`, `inspect --crop`)                       | 🚫     |

## Image › Adjustments

| Photoshop                              | openretouch                                            | Status |
| -------------------------------------- | ------------------------------------------------------ | ------ |
| Brightness/Contrast, Exposure          | `exposure`, `contrast`                                 | ✅     |
| Levels, Curves                         | `levels`, `curves` (per channel)                       | ✅     |
| Shadows/Highlights                     | `highlights-shadows`, `whites-blacks`                  | ✅     |
| Vibrance, Hue/Saturation               | `vibrance`, `hsl`                                      | ✅     |
| Color Balance, Split toning            | `color-grade`                                          | ✅     |
| Photo Filter, white balance            | `white-balance`, `fill` + `blend`                      | ✅     |
| Color Lookup                           | `lut` (.cube)                                          | ✅     |
| Black & White, Desaturate              | `black-and-white` (per-hue mix)                        | ➕     |
| Channel Mixer                          | `channel-mixer`                                        | ➕     |
| Selective Color                        | `selective-color`                                      | ➕     |
| Gradient Map                           | `gradient-map`                                         | ➕     |
| Invert, Posterize, Threshold, Equalize | `invert`, `posterize`, `threshold`, `equalize`         | ➕     |
| Replace Color / Match Color            | `hsl` + `color-range` mask / `match-color` (ref image) | ✅ ➕  |
| HDR Toning                             | `tone-map`                                             | ➕     |

## Filters

| Photoshop                                           | openretouch                                                         | Status    |
| --------------------------------------------------- | ------------------------------------------------------------------- | --------- |
| Camera Raw (basic, detail, effects)                 | Tone/color ops, `texture`, `clarity`, `dehaze`, `grain`, `vignette` | ✅        |
| Unsharp Mask / Smart Sharpen / High Pass            | `sharpen` (+ `high-pass` op)                                        | ✅ ➕     |
| Reduce Noise / Dust & Scratches / Median            | `noise-reduction` (+ `median`)                                      | ✅ ➕     |
| Add Noise                                           | `grain`                                                             | ✅        |
| Gaussian / Motion / Radial / Lens / Tilt-Shift blur | `blur` op (kind, radius, angle; depth for lens blur)                | ➕        |
| Lens Correction                                     | `geometry.lens` (distortion, vignetting, CA, profile)               | ➕        |
| Liquify / Puppet Warp / Warp                        | `warp` (displacement brush strokes / mesh)                          | ➕        |
| Distort (pinch, twirl, ripple, spherize)            | `distort` op                                                        | ➕        |
| Pixelate (mosaic, crystallize, halftone)            | `pixelate` op                                                       | ➕        |
| Stylize (find edges, emboss, oil paint)             | `stylize` op (`edges`, `emboss`, `oil-paint`, `cartoon`)            | ➕        |
| Render (clouds, lighting, lens flare)               | `render` op                                                         | ➕        |
| Sky Replacement                                     | `ai-segment` sky mask + image layer / `generative-fill`             | 🗓 5 ➕    |
| Generative Fill / Generative Expand                 | `retouch: generative-fill` / `geometry.expand` (outpaint)           | ✅ 🗓 6 ➕ |
| Neural filters (skin smoothing, relight)            | `ai` steps through providers                                        | ➕        |

## Layers and compositing (D21)

| Photoshop                                   | openretouch                                                  | Status |
| ------------------------------------------- | ------------------------------------------------------------ | ------ |
| Adjustment layers + masks + blend + opacity | `steps` with `mask`, `blend`, `opacity`                      | ✅     |
| Pixel / image layers (place another photo)  | `layers: [{ type: "image", file, transform, mask, blend }]`  | ✅     |
| Groups, clipping masks                      | `group` layer, `clip: true`                                  | ✅     |
| Vector masks                                | `path` mask on a layer                                       | ✅     |
| Fill layers (solid, gradient, pattern)      | `fill` layer                                                 | ✅     |
| Layer styles (shadow, stroke, glow, bevel)  | `effects` on a layer                                         | ✅     |
| Smart objects / smart filters               | Image layer with its own `steps` (non-destructive by design) | ✅     |
| Free Transform / Perspective / Warp         | Layer `transform` (scale, rotate, skew, corners, mesh)       | ✅ ➕  |
| Auto-Align / Auto-Blend / Photomerge / HDR  | `merge` op over several sources                              | ➕     |
| Canvas Size / Image Size                    | `geometry.canvas`, export `resize`                           | ➕ ✅  |
| Export As (formats, presets, color space)   | `exports`                                                    | ✅     |
| Layered PSD out                             | `exports: psd, layered`                                      | 🗓 4    |
| Actions / Batch                             | Looks (`extends`) + `openretouch batch`                      | ✅ 🗓 7 |
| History                                     | Git history of the edit file                                 | ✅     |

## Summary

- **Already covered** (schema today): tone, color, curves, HSL, grading, LUTs, masks (gradient,
  radial, polygon, pen path, brush, ranges, AI subject), healing, clone, inpaint, generative fill,
  crop/straighten/perspective, exports.
- **Layers** (D21): image, text, shape, fill, adjustment and group layers with masks, clipping,
  27 blend modes, Free Transform and layer styles. Mesh warp is still missing.
- **Many small gaps:** more adjustments (B&W, channel mixer, selective color, gradient map,
  posterize…) and filters (blur family, liquify, distort, stylize, lens correction). Each is an
  additive op with tests.
- **Not applicable:** view tools (zoom, hand, rotate view). `render --proxy` and
  `inspect --crop` replace them.
