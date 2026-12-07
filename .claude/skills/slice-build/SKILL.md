---
name: slice-build
description: Build one approved slice spec. Splits it into at most 5 tasks, picks a model per task by complexity (Haiku / Sonnet / Opus), runs tasks one at a time through the implementer subagent, then runs checks and reviewers and opens the PR. Use when the user asks to build an approved slice (e.g. "build S2"), or run /slice-build followed by the spec path, e.g. docs/specs/S2-auth.md
argument-hint: "[docs/specs/Sn-name.md]"
---

Build the slice described in `$ARGUMENTS`.

## 0. Preconditions (stop if any fails)
- The spec exists and its status line says **Approved**, and it has a **How to verify by hand** section (if missing, draft one and ask the user to approve it).
- You're on the slice branch (`feat/<slice-name>`), branched from an up-to-date `main`, with a clean working tree.

## 1. Plan (plan mode, read-only: no code yet)
Enter plan mode (`EnterPlanMode`). Read the spec, `CLAUDE.md` and the code the slice touches. Write a design plan of one screen or so, covering only design that isn't already in the spec or `CLAUDE.md`. Skip a section that has nothing new and say so.

1. **Data model:** every Firestore collection or field added or changed, one example document each, indexes, rules.
2. **Contract:** `functions/openapi.yaml` changes (paths, schemas, status codes) and any stream event shapes.
3. **Module map:** new files and what each one owns.
4. **Config added:** names and defaults (each goes in `config.ts` and `.env.example`).
5. **Open questions:** anything that needs the user's decision, asked now rather than mid-build.
6. **Task table:**

| Task | Goal | ACs covered | Files (create / modify) | Depends on | Complexity | Model |
|---|---|---|---|---|---|---|

Rules:
- **At most 5 tasks.** Each task is one concern and a handful of commits.
- **Every acceptance criterion maps to a task and a named test.** List any AC you can't map.
- **Complexity → model** (when unsure, pick the higher one):
  - **trivial → `haiku`:** config, copy, renames, docs, one obvious edit following an existing pattern.
  - **normal → `sonnet`:** a typical endpoint, component or composable with tests, following existing patterns.
  - **complex → `opus`:** security-sensitive code (auth, tokens, OAuth, Firestore rules, gateway checks), concurrency (transactions, locks, single-flight refresh), the stream parser, or anything that shapes the design for later slices.
- **Order:** tasks run one at a time on the slice branch, in dependency order (no parallel runs, no worktrees: they crash the editor on this machine).

Present the plan with `ExitPlanMode` and **wait for the user's approval** (they may change the design, models, or split or merge tasks). Build nothing until it's approved.

## 2. Build
For each task, in order:
- Spawn one `implementer` subagent with the task's model, on the slice branch. Give it the task row, the approved plan, the spec path and the branch.
- If the usage limit cuts an implementer off, resume it (SendMessage) rather than starting a new one; uncommitted files are its partial work.
- **Push after each task lands** so the user can review commit by commit while the next task runs.
- If an implementer reports it's blocked or needs a design decision, stop and ask the user.

## 3. Check
- Run type-check, lint and tests for every folder changed (including rules tests on the emulator if rules changed).
- Call the reviewers with the changed-file list and those results: `frontend-reviewer` for `frontend/`, `backend-reviewer` for `functions/`, `firestore.rules` and `functions/openapi.yaml`.
- Show the combined findings table. **Fix Blockers** in new commits (never amend). Ask the user about each "Should fix"; skip Nits unless they want them.

## 4. Finish
- Report an **AC table**: AC · test name · pass/fail · notes, plus any deviation from the spec and anything deferred.
- List the spec's **How to verify by hand** steps (updated if the build changed anything) and ask the user to run them before merging. Browser end-to-end automation is intentionally deferred, so these steps are the slice's user-level check.
- Deploy if the slice changes deployed behaviour, and say what was deployed.
- Open the PR (`gh pr create`) with: summary, what to read first, AC table, **how to verify by hand** (the numbered steps), deferred items. The user merges with a merge commit.

## Never
More than 5 tasks · parallel tasks or worktrees · force-push or amend · paid API calls (Anthropic) without asking · design decisions not in the spec or `CLAUDE.md`.
