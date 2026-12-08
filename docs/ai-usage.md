# How AI was used to build Genesis

Genesis was built with Claude Code. Specs and checks drove the work, not free-form prompting.

## Approach

- **Spec first, per slice.** Each slice (auth, OAuth, projects, gateway, generation, workspace, preview) started from a one-page spec in [`docs/specs/`](specs/). The spec had numbered acceptance criteria, each tied to a named test, plus hand-verification steps. Building started only after the spec was approved.
- **Plan before code.** A read-only design plan (data model, contract and stream events, module map, config, open questions, task table) was reviewed and approved before any code was written.
- **Model per task.** Implementer subagents took one task each, with the model picked by difficulty (Haiku, Sonnet or Opus). Each committed small, single-concern commits.
- **Independent reviewers.** Two read-only reviewer subagents, `backend-reviewer` (Opus) and `frontend-reviewer` (Sonnet), ran after type-check, lint and tests passed. They have no edit or shell tools, so they can only report; fixes landed as new commits. The session that wrote the code never graded itself.
- **Rules that hold.** Project rules live in [`CLAUDE.md`](../CLAUDE.md). The things that must never happen are enforced by tools, not by prompt text: a secret-scan pre-commit hook, CI on every PR, branch protection, and generated types checked for freshness.

## How outputs were verified

- Type-check, lint and unit tests after every task. API chain tests and Firestore rules tests on the emulator.
- Reviewer findings triaged: Blockers fixed, the rest fixed or recorded as known limitations.
- Hand-verification steps from each spec, run on the deployed URLs or the emulators before merging.
- PR checks confirmed on GitHub (`gh pr checks`), not just locally.
- Live checks against the HighLevel sandbox: each gateway operation, token refresh, two users on one sub-account, install by role.

## Notable failures and how they were caught

- **Auth was silently skipped.** The OpenAPI `servers` URLs made the request validator treat every `/v1` path as outside the spec, so `GET /v1/me` without a token returned 200. Caught by the implementer's own "no token → 401" chain test. Fixed, and unknown paths are now 404.
- **The OAuth design missed login-CSRF.** A signed, single-use `state` stops forgery and replay, but not an attacker sending their own authorize link to a victim. `backend-reviewer` flagged it as a Blocker. Fixed with a browser-binding cookie.
- **A deploy "passed" but Hosting was never released.** Piping `firebase deploy` through `tail` hid a failing exit code. Caught by checking the live page. Deploys are now verified against the live URL.
- **CI was red while "all checks pass" was reported.** A test reached the real Firebase init, which only worked locally because of a `.env.local` file. Caught by the developer on the PR. Since then, PR checks are read on GitHub and the frontend tests are run once with the env file blanked.
- **A Firestore-reserved ID could cause a 500.** Widening the `locationId` pattern let `__x__` through. `backend-reviewer` caught it, and the pattern now rejects it with a 422.
- **Tests that tested the bug.** Plan-card ticks never matched, because the model writes `path: note` while the tests used bare paths. A hand check caught it. A reviewer also found a unit test that asserted a hidden Retry button, i.e. the bug itself.
- **A spec'd feature that no task built.** The "new code appears when the run finishes" notice fell between two tasks, and no test named it. Caught by the developer during hand verification. Since then each acceptance criterion maps to a named test.
- **Formatting churn.** Prettier was run over `functions/`, which isn't Prettier-formatted. Caught from a diff stat. A follow-up commit restored the formatting; pushed history was never rewritten.

## Lesson

Prompts guide, checks decide. The failures that got through self-review were caught by negative tests, independent reviewers, hand verification on the real deployment and CI, so each of those stayed in the loop for every slice.
