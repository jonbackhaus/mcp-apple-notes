# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:6cd5cc61 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


## Build & Test

```bash
npm run typecheck
npm test            # builds, then runs the hermetic suite (no Notes, network or model)
```

CI (`.github/workflows/ci.yml`) runs the suite on macOS for every PR, on the oldest
supported Node and a current one. It cannot catch real-Notes or real-model failures.

Entire (`entire[bot]`) adds a link to the PR's Trail to each PR description, e.g.
https://entire.com/gh/jonbackhaus/-/trails/7/changes/mcp-apple-notes/5 for PR #5.
Keep that block (`entire-trail-link-start` to `-end`) when editing a description.

## Architecture Overview

_Add a brief overview of your project architecture_

## Conventions & Patterns

- Never call `process.exit()` once an embedding model may be loaded; onnxruntime-node aborts. Dispose the provider and set `process.exitCode`.
- In server mode stdout carries only MCP JSON-RPC. Log through `src/logger.ts` (stderr).
- For manual runs, never use the real index: set `APPLE_NOTES_MCP_DB` to a temp file, put a stub `osascript` first on `PATH`, and point `APPLE_NOTES_MCP_MODEL_CACHE` at a copy of the model cache.
- Several servers and the CLI write to one index. If a write depends on a check, do the check inside the same `BEGIN IMMEDIATE` transaction (see `beforeWrite` in `src/db/notesRepo.ts`).
- Never index or return a password-protected note's text, even if Notes returns it: title only.
- Anything cached in memory from the index must be keyed on `NotesRepo.generation`, which also changes when another process writes.
- Changes to embeddings or shutdown also need a check against the real model; the test suite cannot catch those failures.
- Empty, null or missing data from Notes, the model cache or a tool is a failure until shown otherwise. Report it; never write or prune on it.
- Before fixing a guard or a removal, list every read, write, delete and cache path it must cover.
- Changes to `JXA_SCRIPT` also need a run on the real Notes library: ask Jonathan first, use a temp DB and `EMBEDDINGS_PROVIDER=hash`, print counts only, then delete the DB.
