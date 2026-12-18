# Contributing

Thanks for helping build openretouch.

## Setup

```bash
corepack enable        # provides pnpm 12 from package.json
pnpm i
pnpm check             # lint + format check + typecheck + tests
pnpm build
```

Node ≥ 22.12. Run the CLI from source with `pnpm openretouch <command>`.

## Ground rules

- **Originals are never modified.** Every output comes from source image + edit file.
- **Edit files are data.** No code execution inside edit files, ever.
- **The Zod schema is the source of truth.** If you change `packages/schema/src/schema.ts`, run
  `pnpm schema:gen`, update `docs/edit-file.md`, and add tests. Changing the meaning of an existing
  field needs a schema version bump and a migration.
- **Agent-first CLI.** One JSON document on stdout; stable error `code`s; a `hint` that says how to fix it.
- **Small core.** No Python. Heavy/AI dependencies go in optional packages loaded on demand.
- **Licensing hygiene.** Every runtime dependency, model or asset needs a row in
  `THIRD_PARTY_LICENSES.md`. No non-commercial models by default. Only CC0 or self-made images in the repo.
- **Image tests use perceptual tolerances** (SSIM, ΔE2000), not byte equality.

## Pull requests

- Keep PRs focused; include tests.
- `pnpm check` and `pnpm build` must pass (CI runs them on Linux, macOS and Windows, Node 22 and 24).
- For visual changes, attach before/after images (proxies are fine).
- Record decisions that are costly to reverse in `docs/decisions.md`.

## Commit messages

Short imperative subject (`Add radial mask feather`), body explaining why when it isn't obvious.
