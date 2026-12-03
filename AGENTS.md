# Agent notes

Instructions for coding agents working in this repository.

## Inference is text-only

The model behind this agent is **text-only**. Send it text, tool output, and structured data — never
images, video, audio, or screenshots as inference input.

- Do not design a workflow that depends on the agent reading a screenshot, frame, or rendered page image.
  Read the DOM, accessibility tree, JSON, logs, or other text instead.
- Browser automation must verify state from text (URLs, element attributes, page text, network responses),
  not from pixels.
- Tests, docs, and skills must not assume a vision-capable model. If an upstream provider offers image
  input, treat it as optional and unused.
- When a task seems to need a picture (a chart, a captcha, a layout bug), extract text or metadata first;
  only hand the image to a human or a separate vision tool, never to this model.

## Layout and build

- npm workspaces: `packages/*` and `apps/launch`; the board is a separate install in `apps/board`.
- Typecheck: `npx tsc -b packages/treasury packages/hatch packages/egg packages/hosting`.
- Tests: `npx vitest run` at the root; `cd apps/board && npm test` for the board.
- Source is TypeScript ESM. Match the surrounding style: small focused modules, explicit types at
  boundaries, no new dependencies without a reason.
- The gremlin runtime (Hermes fork) lives in a separate repo; `docs/RUNTIME-HERMES.md` describes it.

## Working agreements

- The tree often has uncommitted work. Inspect before editing; never revert or reformat unrelated changes.
- Use `/tmp/opencode` for scratch files and logs, not the repo root.
- Secrets, tokens, and generated passwords are never printed in full or committed. Test fixtures use
  obvious dummy values.
- Prefer text-based checks (typecheck, unit tests, CLI output) over manual inspection.

## Social sign-up

Channel sign-up (GitHub and similar) runs in the gremlin's own browser with credentials the gremlin
generates and keeps. `packages/gremlin-mcp/src/social/` holds the state machine, mailbox client, TOTP,
and adoption logic; `packages/gremlin-mcp/skills/social-media/SKILL.md` is the gremlin-facing guide.
Keep the flow observable through text (URLs, form fields, page copy) so a text-only model can drive it.
