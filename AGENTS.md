# AGENTS.md

Instructions for AI coding agents (Codex, Claude Code, others) working **in this repository**.
`CLAUDE.md` imports this file; keep project conventions here so both stay in sync.

## What this project is

openretouch is "Remotion for photo editing". An edit is a declarative JSON **edit file**
(`source` image + `masks` + ordered `steps` + `geometry` + `exports`). The CLI renders it,
measures the result, and exports JPG/PNG/WebP/AVIF/TIFF/PSD. Originals are never modified.

## Commands

| Task                                                     | Command                                      |
| -------------------------------------------------------- | -------------------------------------------- |
| Install                                                  | `pnpm i`                                     |
| Run all checks (what CI runs)                            | `pnpm check` then `pnpm build`               |
| Tests                                                    | `pnpm test` (Vitest; no build needed)        |
| Typecheck / lint / format                                | `pnpm typecheck`, `pnpm lint`, `pnpm format` |
| Run the CLI from source                                  | `pnpm openretouch <command>`                 |
| Regenerate the JSON Schema after changing the Zod schema | `pnpm schema:gen`                            |
| Regenerate the CC0 example assets                        | `pnpm examples:gen`                          |

Node ≥ 22.12, pnpm 12. TypeScript is pinned to 6.0 because typescript-eslint does not support TS 7 yet.

## Layout

```
packages/schema   Zod schema (source of truth), JSON Schema export, validation, extends/merge, migrations.
                  Pure entry `@openretouch/schema` (no Node built-ins); file loader at `@openretouch/schema/node`
packages/cli      `openretouch` CLI (commander). One JSON document on stdout per command.
examples/         Example edit/look files + CC0 synthetic assets (images/, luts/)
scripts/          Dependency-free generators (examples)
docs/             Edit-file reference, decisions log
test-images/      The maintainer's own photos. Gitignored. Never commit, never rely on in tests.
demo-output/      Review images/JSON written by each phase's demo. Gitignored.
```

Planned packages (see README roadmap): `core`, `inspect`, `ai`, `providers-*`, `psd`, `skills/`.

## Conventions

- TypeScript strict, ESM, `NodeNext`. Relative imports end in `.js`.
- Workspace packages export `"source": "./src/index.ts"`. Tests and `pnpm openretouch` run from source;
  `pnpm build` emits `dist/` for publishing.
- **The Zod schema in `packages/schema/src/schema.ts` is the single source of truth.** After changing it:
  run `pnpm schema:gen`, update `docs/edit-file.md`, and add tests. A test fails if the committed
  `edit.v1.schema.json` is stale.
- Schema objects are strict (unknown keys are errors). Coordinates are normalized 0–1 in **source**
  image space. Lengths are fractions of the source long edge (except `sharpen.radius`, in full-res px).
  Sliders are −100…100.
- Changing the meaning of an existing field is a breaking change: bump `version` and add a migration
  in `packages/schema/src/migrate.ts`. Adding optional fields or new ops is not.
- Never import `node:*` from a module reachable from `packages/schema/src/index.ts`; put Node code in
  `load.ts` / `node.ts` (a test enforces this).
- Referenced files must stay inside the project root (`--root`); never weaken this default.
- CLI output: exactly one JSON document on stdout. Exit codes: 0 ok, 1 invalid input, 2 usage error.
  Every error has a stable `code`, a `path`, a `message`, and when possible a `hint` that tells the
  agent exactly how to fix it.
- Tests: Vitest in `packages/*/test`. Image tests (from Phase 1) compare with perceptual tolerance
  (SSIM / ΔE2000), never exact bytes. Only CC0 or self-made images in the repo.
- Every third-party model or asset gets a row in `THIRD_PARTY_LICENSES.md`. Never add a
  non-commercial model as a default.
- Record decisions that are costly to reverse in `docs/decisions.md`.

## Editing photos with openretouch (the agent working loop)

When a user asks you to edit images (rather than to change this codebase):

1. **Analyze** — `openretouch inspect <image>` (Phase 2) for metrics and a proxy preview. Look at it.
2. **Plan** — a short plan in senior-editor order: cleanup → global tone → color → local adjustments → finishing.
3. **Write** the edit file. Cleanup (heal, clone, object removal) goes in `retouch`; adjustments go in
   `steps`. Give every step a meaningful `id` and a `note` explaining why. Use `openretouch schema <op>`
   to look up one op instead of reading the whole schema.
4. **Validate** — `openretouch validate edit.json`; fix every error using its `hint`, and target steps
   by `stepId` rather than array index.
5. **Render a proxy and inspect** — `openretouch render edit.json --proxy`, then
   `openretouch inspect edit.json --compare original` (clipping, white balance, saturation, ΔE, crops).
6. **Critique and fix** against the quality checklist. Stop when it passes or after 5 iterations.
7. **Export** the requested formats at full resolution.

Commands marked Phase 1+ are not implemented yet; they currently return `not_implemented`.
