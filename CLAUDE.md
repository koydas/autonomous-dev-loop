# CLAUDE.md — autonomous-dev-loop

GitHub-native autonomous dev loop: **Issue → AI validation → Code generation → PR → AI review → Auto-fix loop → Human merge.**
Setup: `docs/code-generation.md` · Failure triage: `docs/runbook.md` · Tests: `docs/testing.md`.

## Rules

`AGENTS.md` is the single source of engineering rules for every agent (Codex and Claude Code); it is imported here, never restated:

@AGENTS.md

Procedures live in `.claude/skills/` and load on demand from their `description`: `edit-guardrails`, `test-protocol`, `changelog-gate`, `observability-contract`, `pr-review-workflow`, `draft-ticket`, `new-adr`. Read the matching skill before the task it names (editing `scripts/` or `prompts/`, adding an ADR, answering review threads, …).

The `new-adr` procedure is vendored from [ai-dev-tools skill-kit](https://github.com/koydas/ai-dev-tools/tree/main/skill-kit/new-adr) (canonical SHA-256: `2f4d27fa15a10227afbbef20d1b54f369f20d30882e566e6706c179928a37194`). Repository-specific requirements remain in `.claude/skills/new-adr/references/repo-policy.md`. Update the shared file via a reviewed PR; do not overwrite the local policy. From the matching toolbox checkout, run `node scripts/check-skill-kit.mjs /path/to/autonomous-dev-loop` with `--shared` to verify drift across both `.claude/skills/new-adr/` and the portable `.agents/skills/new-adr/` copy.

## Before pushing

Commands and the CI-gate checklist are in `AGENTS.md` → **Local Checks** (shared with Codex). On top of that, Claude Code has:

### Test gate (hooks in `.claude/settings.json`)

- **Stop** — at the end of each turn, `npm test` runs once if `scripts/`, `prompts/`, `config/`, `evals/` or `.github/workflows/` differ from the merge-base with `origin/main` (working tree or branch commits). A failure keeps the turn going with the failing tests.
- **PreToolUse `git push`** — tests `HEAD`, i.e. what is pushed: refused while those paths have uncommitted or untracked changes (commit or stash first), and while the committed change set has not passed.
- While iterating, run the one test file (`node --test scripts/tests/<name>.test.mjs`); the full suite is the gate at the end of the turn, not a loop step.
- Results are cached per change set (`.claude/hooks/test-gate.mjs`): an unchanged set is never re-run, so iterating edits costs one suite run per turn, not one per edit.

## Toolbox — koydas/ai-dev-tools

`.claude/settings.json` declares the `ai-dev-tools` plugin (trust the folder → install offered). Useful here:

| Need | Command |
|---|---|
| Evidence-grounded review of a PR, posted on the PR | `/ai-dev-tools:pr-review <n>` |
| Apply the fixes of that review and of human PR comments (blocking, then in-scope non-blocking and nits; bots ignored) | `/ai-dev-tools:pr-fixer` |
| Interactive issue → patch (human-gated alternative to the `ready-for-dev` pipeline) | `/ai-dev-tools:issue-code-generation <n> [--strict]` |
| Check a branch against an issue's acceptance criteria | `/ai-dev-tools:ac-check <n>` |
| Draft proposals for changes to the loop from its published `findings.json` (read-only: nothing is posted or created; the Diagnostics card of a finding with a lever shows the command) | `/ai-dev-tools:loop-insights [--finding <key>]` |

Its reviewer discovers checks from `CLAUDE.md`/`AGENTS.md` and `.github/workflows/`: the **Local Checks** table is the list it runs. Repo rules win over toolbox defaults — after fixing review threads, follow `pr-review-workflow` (`@Codex review` only when code changed).

## Cloud sessions (claude.ai/code)

- Repository-declared plugins are not installed in cloud sessions. To get the toolbox, add to the environment's setup script:
  `git clone --depth 1 https://github.com/koydas/ai-dev-tools "$HOME/ai-dev-tools" && node "$HOME/ai-dev-tools/scripts/sync-claude.mjs"` — commands are then un-prefixed (`/pr-review`).
- `gh` is not authenticated: use the GitHub MCP tools for PRs, reviews and comments; `gh api` REST calls go through the proxy.
- A session with several repositories reads no hooks or permissions from this file: run the **Local Checks** list by hand.
