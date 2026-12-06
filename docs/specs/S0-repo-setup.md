# S0: Repository, guardrails and Claude Code setup

**Status:** Approved
**Branch:** `feat/repo-setup` (the very first commit goes on `main`, see below)

## Goal
A public GitHub repo whose history starts with secret hygiene, containing the project's Claude Code instructions, agents and skill, ready for S1 to add the skeleton.

## Acceptance criteria
1. The repo `genesis-app-builder` exists on GitHub, **public**, created with `gh repo create` (no README, .gitignore or licence added by GitHub). — check: `gh repo view --json visibility`
2. **The first commit on `main`** contains only `.gitignore`, `.env.example` and the secret-scan pre-commit hook (+ its setup note). `.gitignore` covers: `.notes/`, `CLAUDE.local.md`, `.env`, `.env.*` (but not `.env.example`), `*.local`, service-account JSON (`*-firebase-adminsdk-*.json`, `service-account*.json`), Firebase emulator data and debug logs, `node_modules/`, build output (`dist/`, `functions/lib/`), coverage, OS/editor files. — check: `git show --stat <first commit>`
3. The secret-scan hook blocks a commit containing a fake Anthropic-style key (`sk-ant-` followed by random characters) and allows a clean commit. Hook runs from a committed hooks folder (`git config core.hooksPath .githooks`), using `gitleaks` if installed, otherwise a small pattern scan (Anthropic keys, Google API keys, private-key blocks, generic `secret=`/`token=` assignments). — check: try both commits, paste the output in the PR.
4. `git status --ignored` shows `.notes/` and `CLAUDE.local.md` as ignored; neither appears in any commit. — check: `git log --all --stat | grep -E "\.notes|CLAUDE\.local"` returns nothing.
5. Then, as **separate commits** on `feat/repo-setup`: `CLAUDE.md` · `.claude/agents/` (frontend-reviewer, backend-reviewer, implementer) · `.claude/skills/slice-build/SKILL.md` · `docs/specs/TEMPLATE.md` + this spec · `.firebaserc` with default project `genesis-app-builder-989e5`. Conventional Commit messages.
6. GitHub push protection is enabled for the repo (on by default for public repos; confirm in Settings → Code security, or via `gh api`). — check: note in the PR.
7. PR opened from `feat/repo-setup` to `main` with summary, what to read first, how to test, AC table; the user merges with a merge commit.

## How to verify by hand
1. `gh repo view genesis-app-builder --web` → the repo page opens; it shows **Public**.
2. On GitHub, open the commit history of `main` → the first commit lists only `.gitignore`, `.env.example` and the hook files.
3. In the terminal: `git status --ignored` → `.notes/` and `CLAUDE.local.md` appear under "Ignored files".
4. Create a scratch file containing `sk-ant-` followed by random letters, `git add` it, try to commit → the commit is **blocked** by the hook; remove the file.
5. Open the PR → it has the AC table and the hook test output; the branch shows separate commits for CLAUDE.md, agents, skill, specs and `.firebaserc`.

## Out of scope
Any app code, `firebase.json`, scaffolds, ESLint, CI (S1 and later). A licence file (open question).

## Notes
- D16 (public repo, secret hygiene first), D23 (layout, notes, commits), D30 (process, reviewers, skill).
- This spec is pre-written and approved so S0 can start straight away; from S1 on, Claude Code drafts each spec and the user approves it.
