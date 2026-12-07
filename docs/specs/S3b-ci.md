# S3b: CI and container-image cleanup

**Status:** Approved (by the user, 7 Dec). <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/ci`

## Goal
Every PR and every push to `main` runs the existing checks for both folders and the emulator tests on GitHub Actions, and `main` can't be merged unless they pass. Old function container images are cleaned up automatically, so `firebase deploy` no longer fails at the cleanup step.

## Acceptance criteria
1. **Workflow:** `.github/workflows/ci.yml` runs on `pull_request` and on `push` to `main`. It has three parallel jobs, `functions`, `frontend` and `rules`, each on Node 22 with `npm ci` and the npm cache. A newer run on the same branch cancels the older one. The workflow uses no secrets and has `permissions: contents: read`. — test: the first green run on the `feat/ci` PR
2. **functions job:** runs `typecheck`, `lint`, `test`, `lint:api` (redocly) and `check:types` (the generated types in both folders match `openapi.yaml`). — test: the `functions` job is green on the PR. Edge case: the stale-types run in step 4 below goes red.
3. **frontend job:** runs a new `ci:lint` script (oxlint + eslint **without** `--fix`, so CI never fixes code silently; not `lint:ci`, because `lint` runs `run-s "lint:*"` and would pick it up), then `typecheck`, `test` and `build-only`. — test: the `frontend` job is green on the PR
4. **rules job:** installs Java (Temurin 21) and firebase-tools (pinned to 15.38.1, the local version), caches the emulator download, and runs `npm --prefix functions run test:rules`. That covers the Firestore rules tests and the emulator transaction tests (`oauth/refresh.test.ts`, `oauth/repo.test.ts`) on the `demo-genesis` project, with no login. — test: the `rules` job is green on the PR
5. **Branch protection:** after the first green run, `main` requires the three checks (`functions`, `frontend`, `rules`) to pass before a PR can merge. Admin bypass stays allowed (solo repo, emergency fixes). — test: hand step 5
6. **Image cleanup:** run `firebase functions:artifacts:setpolicy --location asia-south1 --days 1` once (from the user's machine, not CI). Then `firebase deploy --only functions` completes without the cleanup-step error, and `GET /v1/health` on the deployed function returns ok. The 6 Dec "not set for now" note in `DECISIONS.md` is updated. — test: hand step 6

## How to verify by hand
1. Open the `feat/ci` PR → expect: the three checks `functions`, `frontend` and `rules` all run and go green.
2. Open the Actions run → expect: the jobs ran side by side. On a second run, the `rules` job logs a cache hit for the emulator.
3. Grep the workflow for `secrets.` → expect: no matches.
4. On a throwaway branch, add a field to `openapi.yaml` without regenerating the types and open a draft PR → expect: the `functions` job fails at `check:types`. Close the PR and delete the branch.
5. GitHub → Settings → Branches → `main` → expect: the three checks are required. A PR with a red check shows "Merging is blocked".
6. Run `firebase functions:artifacts:setpolicy --location asia-south1 --days 1`, then `firebase deploy --only functions` → expect: the deploy finishes with no cleanup error, and `curl <function-url>/v1/health` returns ok.

## Out of scope
- Deploying from CI. Deploys stay manual from the user's machine.
- Coverage reports and gates.
- Secret scanning in CI (the pre-commit hook and GitHub push protection already cover it).
- A count-based "keep last N images" policy (it needs `gcloud` and a policy file). We roll back by redeploying from git, so a 1-day age rule is enough.
- The rest of the proposed Monday re-plan (to be confirmed separately).

## Notes
- Live deployments aren't affected by the cleanup: Cloud Run keeps its own copy of each deployed revision's image. Only console rollback to an old revision is lost.
- Updates D27/S1 deployment note (Artifact Registry cleanup policy, 6 Dec): now set to 1 day (the user, 7 Dec).
- Named S3b because it sits between S3 and S4 and doesn't renumber the agreed slices.
