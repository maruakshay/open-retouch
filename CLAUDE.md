# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- Run `pnpm check` before saying work is done; run `pnpm build` too if you touched package exports or the CLI entry.
- To look at an image result, read the PNG/JPG with the Read tool; prefer proxies and crops in
  `demo-output/` over full-resolution files (cheaper and enough to judge).
- Never commit anything from `test-images/` or `demo-output/`.
- Ask before decisions that are costly to reverse (schema meaning changes, new heavy dependencies,
  model licenses); offer 2–3 options with a recommendation.
