<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
    <img src="docs/assets/logo.svg" alt="openretouch" width="330" />
  </picture>
</p>

# openretouch

**Remotion for photo editing.** Drop in photos, tell your AI coding agent (Claude Code, Codex, …) how
to edit them in plain language — _"retouch these portraits like a magazine editor, warm film look,
remove the trash can in photo 3, export PSD + Instagram JPG"_ — and it edits like a senior retoucher:
it writes a declarative **edit file**, renders it, measures the result, and fixes it until it passes.

> **Status: Phase 0.1 (scaffold + schema review fixes).** The edit-file schema, JSON Schema, `validate`, `schema` and `migrate` work.
> `render` and `export` work today (all steps, masks, layers, geometry and every export format). Inspection, AI masks and AI retouch arrive in the phases below.

## Why

- **Non-destructive.** Originals are never modified. Every output is `source image + edit file`.
- **Edits are data.** JSON validated by a strict schema; no code runs inside an edit file. Re-render,
  tweak one step by id, or apply the same look to 500 images.
- **Agent-first.** Every command prints one JSON document with stable error codes and fix hints, and
  the agent can _see_ (previews, crops) and _measure_ (clipping, white balance, ΔE, SSIM) its work.
- **Small core.** No Python, no PyTorch. AI models are optional and download on first use, with
  checksums and clear licenses. Local (ONNX) or remote providers, same edit file.
- **Quality pipeline.** ICC-managed decode, linear-light Float32 processing in a wide gamut
  (linear Rec.2020), conversion to the output color space only at export.

## How it works

```mermaid
flowchart LR
  U["You: 'warm film look,<br/>remove the trash can'"] --> A[AI agent<br/>+ openretouch skills]
  A -- writes / edits --> E[(edit.json)]
  S[(source photo)] --> R
  E --> V[validate] --> R[render<br/>proxy or full]
  R --> I[inspect<br/>metrics + previews]
  I -- "clipping? halos?<br/>skin tone? too much?" --> A
  R --> X[export<br/>JPG · PNG · WebP · AVIF · TIFF · PSD]
```

How it works, with an interactive demo: [docs/index.html](docs/index.html).

## Quick start (Phase 0)

```bash
pnpm i
pnpm openretouch validate examples/basic.json
pnpm openretouch validate examples/broken.json   # see the errors an agent gets
pnpm openretouch schema --list                   # every op, retouch op and mask type
pnpm openretouch schema color-grade              # the schema for one op
```

An edit file:

```json
{
  "$schema": "../packages/schema/edit.v1.schema.json",
  "version": 1,
  "source": "images/chart.png",
  "masks": {
    "top": { "type": "linear-gradient", "from": [0.5, -0.15], "to": [0.5, 0.45] }
  },
  "retouch": [
    { "id": "dust", "op": "heal", "region": { "type": "box", "box": [0.31, 0.27, 0.33, 0.29] } }
  ],
  "steps": [
    { "id": "wb", "op": "white-balance", "temperature": 8, "note": "slightly warm" },
    { "id": "tone", "op": "highlights-shadows", "highlights": -30, "shadows": 20 },
    {
      "id": "curve",
      "op": "curves",
      "rgb": [
        [0, 0.02],
        [0.75, 0.78],
        [1, 0.98]
      ],
      "blend": "luminosity"
    },
    { "id": "sky-darken", "op": "exposure", "ev": -0.4, "mask": "top" },
    { "id": "look", "op": "lut", "file": "luts/warm-film.cube", "opacity": 0.6 }
  ],
  "geometry": { "straighten": -1.5, "crop": { "aspect": "4:5" } },
  "exports": [{ "format": "jpg", "preset": "instagram-4x5", "quality": 88, "sharpen": "screen" }]
}
```

- Coordinates are **normalized 0–1** in source-image space; lengths are fractions of the long edge,
  so a 1600 px proxy looks like the full render.
- Cleanup (`retouch`) always runs on the source first, so grading changes never re-run healing or AI removal.
- Every step has a stable `id`, so "make the look weaker" is a one-field change.
- Looks (`"kind": "look"`) are reusable; an edit can `extends` a look and override steps by id.

Full reference: [docs/edit-file.md](docs/edit-file.md). Design decisions: [docs/decisions.md](docs/decisions.md).

## CLI

| Command                                                                   | Status     |
| ------------------------------------------------------------------------- | ---------- |
| `openretouch validate <files…> [--no-check-files]`                        | ✅ Phase 0 |
| `openretouch schema [--out file]`                                         | ✅ Phase 0 |
| `openretouch render <edit.json> [--proxy [px]] [--out file]`              | ✅ Phase 1 |
| `openretouch export <edit.json> [--format …] [--preset …] [--out dir]`    | ✅ Phase 1 |
| `openretouch inspect <edit.json\|image> [--compare original] [--crops …]` | Phase 2    |
| `openretouch models list\|pull\|clear`                                    | Phase 5    |
| `openretouch batch <look.json> <glob>`                                    | Phase 8    |
| `openretouch init`                                                        | Phase 7    |

Exit codes: `0` ok, `1` invalid input, `2` usage error. Output is always one JSON document on stdout.

## Roadmap

| Phase                     | Scope                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **0 — Scaffold** ✅       | Monorepo, CI, edit-file schema v1, JSON Schema, `validate`                                                           |
| **1a — Core pipeline** ✅ | Decode + ICC → linear Rec.2020 Float32, exposure/contrast/tone/levels/curves/WB, exports + presets, `render --proxy` |
| **1b — Core ops** ✅      | HSL, vibrance, LUT, clarity, sharpen, noise reduction, grain, vignette, geometry                                     |
| 2 — Inspect               | Metrics JSON, before/after, histograms, auto crops; first draft of the `openretouch-core` agent skill                |
| 3 — Masks                 | Gradient/radial/polygon/pen-path/brush/luminance/color masks, combine, refine, mask previews                         |
| 4 — Layered PSD           | Render the `layers` stack (image, text, shape, fill, groups, styles); 8/16-bit layered PSD with masks                |
| 5 — AI infrastructure     | Provider interface, model cache, subject + prompted segmentation (ONNX)                                              |
| 6 — Retouch               | Heal/clone, LaMa inpainting, remote provider (fal.ai), result caching                                                |
| 7 — Skills                | Senior-editor skills: portrait, product, color grading, landscape, quality checklist                                 |
| 8 — Release               | Batch with exposure/WB matching, docs, examples gallery, npm release v0.1.0                                          |

Later: local web studio with before/after slider, RAW and PSD import, C2PA credentials for generative
edits, an MCP server wrapper, Rust/WASM hot paths.

## Repository

```
packages/schema   edit-file schema, validation, JSON Schema
packages/cli      the openretouch CLI
examples/         example edits + CC0 assets
docs/             reference + decisions
```

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Agent conventions: [AGENTS.md](AGENTS.md).

## License

MIT for the code. Third-party components and models: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
