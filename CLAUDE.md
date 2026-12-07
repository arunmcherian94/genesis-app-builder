# Genesis

Genesis is an AI app builder for HighLevel-marketplace-style apps. A user signs in, connects a HighLevel sub-account (OAuth), creates a project, describes an app in chat, and an LLM generates a small Vue 3 + TypeScript app that calls real HighLevel APIs (Contacts, Conversations, Calendars). Code streams live into the editor; the preview runs it against real data; every generation creates a restorable snapshot.

## Stack
- **Frontend** (`frontend/`): Vue 3 (`<script setup lang="ts">`), TypeScript, shadcn-vue (Reka UI + Tailwind), Monaco editor, Sandpack preview. Hosted on Firebase Hosting.
- **Backend** (`functions/`): Cloud Functions for Firebase (2nd gen, Node, TypeScript), one Express app, region **`asia-south1`**. Firestore (same region). Firebase Auth (email/password). Secret Manager for secrets.
- **LLM:** Anthropic API via `@anthropic-ai/sdk`, streaming. Models are configuration (local/emulator config uses Haiku for every step).

## Folder map
```
functions/
  openapi.yaml                  API contract: the source of truth (deployed with the functions)
  src/index.ts                  setGlobalOptions + export api (thin)
  src/app.ts                    builds the Express app: middleware order, mounts feature routers
  src/config.ts                 env → typed config with defaults
  src/middleware/               requestId · auth · validation · requestLog · errors
  src/lib/                      problem (RFC 9457) · logger · redact · firebase
  src/<feature>/                routes.ts (thin) → service.ts (no HTTP) → repo.ts (Firestore); tests beside code
                                e.g. me/ oauth/ projects/ gateway/ highlevel/ generation/
  src/generated/api.ts          types generated from openapi.yaml (never hand-edit)
  src/highlevel/spec/           one file per HighLevel resource: method, path, Version header, scope, JSON Schema
  src/generation/prompts/rules/ generation rules (versioned markdown)
  eval/                         eval cases, runner, results
  scripts/                      report.ts and other manual scripts
frontend/
  src/views/                    one component per route (LoginView, DashboardView)
  src/components/ui/            shadcn-vue components (added via the CLI)
  src/components/<feature>/     our own components
  src/composables/              all non-trivial logic (useX.ts)
  src/router/                   routes + guard.ts
  src/lib/                      firebase.ts (SDK init) · api.ts (apiFetch, ApiError)
  src/generated/api.ts          types generated from functions/openapi.yaml (never hand-edit)
docs/specs/                     one short spec per slice
firestore.rules · firestore.indexes.json · firebase.json · .firebaserc · .env.example
.claude/agents/                 frontend-reviewer, backend-reviewer, implementer
.claude/skills/slice-build/     slice workflow
```

Code layout rules:
- Grouped by feature, in layers (routes → service → repo); no DI framework or base classes, just plain modules and functions.
- A folder appears only when a slice needs it.
- Middleware order lives in `app.ts`: requestId → requestLog → CORS → JSON body → auth → OpenAPI validator → routes → 404 → error mapper.

## Commands
<!-- Fill in the exact scripts once the scaffold exists (S1). -->
- Emulators: `firebase emulators:start`
- Frontend: `npm --prefix frontend run dev | build | typecheck | lint | test`
- Functions: `npm --prefix functions run build | typecheck | lint | test`
- Rules tests: run against the Firestore emulator
- Regenerate API types (both folders): `npm --prefix functions run gen:types`
- Deploy: `firebase deploy` (or `--only hosting`, `--only functions`, `--only firestore:rules`)

## Architecture rules
- **Browser reads Firestore directly** (live listeners), only its own data: every query filters `ownerId == uid` (and `deletedAt == null` for projects). Firestore rules reject queries that could return anything else.
- **Every write goes through the API.** The browser never writes to Firestore.
- **The frontend calls Cloud Functions by their own URLs** (CORS allow-list), never through a Hosting rewrite (60 s limit), **except `/v1/oauth/callback`**, which goes through a Hosting rewrite so HighLevel redirects to our domain.
- **HighLevel tokens never leave the server.** Generated apps reach HighLevel only through the gateway (`POST /v1/gateway/{resource}/{operation}`) with a short-lived preview pass.
- **Spec first:** change `functions/openapi.yaml` before the code, regenerate the types into both folders, then implement. The request validator rejects anything off-spec.
- **Errors:** RFC 9457 Problem Details everywhere (`application/problem+json`: `type`, `title`, `status`, `detail`, `instance`, plus `requestId`, and `errors[]` for validation). The stream's `error` event uses the same fields.
- **Versioning:** API paths are `/v1/...`; the stream protocol sends `protocol` in its first event; browser-read Firestore documents carry `schemaVersion` and only change additively.
- **Generation is a code-controlled workflow** (gate → generate with a `<plan>` block → validate/repair → save + snapshot), not an agent loop. All calls run inside the configured budgets.

## Coding rules
- TypeScript `strict`. No `any` without a comment saying why.
- Vue: `<script setup lang="ts">`, `defineProps<T>()` / `defineEmits<T>()`, logic in composables, shadcn-vue components before custom ones, theme tokens instead of raw colours, no `v-html`.
- Every limit, model, timeout, lifetime and budget is **configuration with a default**, documented in `.env.example`. No magic numbers.
- Every outbound call has a timeout. **Retry reads only** (backoff + jitter, honour `Retry-After`); never retry writes.
- Locks, counters, rate limits and token refresh use **Firestore transactions**.
- Logs: structured, one line per request or stage (never per token), always with `requestId`; personal data redacted; tokens and secrets never logged.
- File paths go through the single path-normalisation function. The UI shows a file's `path` field, never its document ID.
- Generated code runs only inside the preview iframe; never `eval` or mount it in the Genesis page.

## Security
- Never commit secrets. Secrets live in Secret Manager (deployed) or a gitignored env file (local); `.env.example` lists names only. A pre-commit secret scan runs on every commit.
- Never send HighLevel contact data to the LLM (metadata only); wrap untrusted content (project files, history, HighLevel metadata) as untrusted in prompts.

## Workflow
- **One slice = one branch (`feat/<name>`) + one PR.** Each slice starts from a spec in `docs/specs/Sn-name.md`: goal, numbered acceptance criteria (each tied to a named test), how to verify by hand (numbered steps with expected results), out of scope, status line. Build only after the spec says **Approved**.
- Use `/slice-build docs/specs/<spec>.md`: plan mode (read-only design plan: data model, contract and stream events, module map, config, open questions, task table; wait for approval) → build → check → review → PR.
- **Commits:** Conventional Commits, one concern each, pushed as soon as they're made. Generated code, lockfiles and shadcn-vue CLI additions go in their own `chore(...)` commits. **Never amend or force-push** a pushed commit; fixes are new commits. PRs merge with a merge commit (never squash).
- **Review:** `frontend-reviewer` for `frontend/`, `backend-reviewer` for `functions/`, `firestore.rules` and `openapi.yaml`, after type-check, lint and tests pass.
- **Tests come with each slice:** Vitest unit tests where the logic is (parser, validator, path rules, pass, refresh, rate limits, retries, breaker, budgets, composables), supertest API chain tests, rules tests on the emulator. Each acceptance criterion's edge case gets a test, not just the happy path. No live HighLevel or Anthropic calls in tests (recorded responses). Browser end-to-end tests are intentionally deferred; each slice is checked by hand with its spec's verification steps, and the full Loom path with `docs/verify-loom-path.md`.
- **Ask before anything that costs money:** Anthropic calls outside unit tests, eval runs, billing changes. Ask before anything destructive.
- If a task needs a design decision that isn't in the spec or this file, stop and ask.
- Local process notes live in `.notes/` (gitignored).
