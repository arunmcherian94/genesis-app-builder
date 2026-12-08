# Genesis: an AI builder for HighLevel apps

Genesis lets a user sign in, connect a HighLevel sub-account with OAuth, create a project and describe an app in chat. An LLM (Claude, streaming) then writes a small Vue 3 + TypeScript app that calls the real HighLevel Contacts, Conversations and Calendars APIs. The code streams live into a Monaco editor. A Sandpack preview runs the app against the sub-account's real data, and every generation creates a snapshot you can restore.

**Loom walkthrough:** https://www.loom.com/share/dd9b55d461cb458a80ebd29c8917a9a0

## Live URLs

| What | URL |
|---|---|
| Frontend (Firebase Hosting) | https://genesis-app-builder-989e5.web.app |
| Cloud Functions base URL (one Express app, `asia-south1`) | https://asia-south1-genesis-app-builder-989e5.cloudfunctions.net/api (e.g. `GET /v1/health`) |
| OAuth callback (Hosting rewrite → the same function) | https://genesis-app-builder-989e5.web.app/v1/oauth/callback |
| API contract | [`functions/openapi.yaml`](functions/openapi.yaml) |

## What's built against the brief

| Brief area | Where it lives |
|---|---|
| Email/password auth, session persists on refresh | Firebase Auth; [`useAuth`](frontend/src/composables/useAuth.ts), route guard in [`router/`](frontend/src/router/) |
| HighLevel OAuth: redirect → callback in a Cloud Function → tokens in Firestore → refresh on expiry | [`functions/src/oauth/`](functions/src/oauth/); tokens in server-only `hlConnections`; single-flight refresh in a Firestore transaction |
| Connection status on the dashboard | "Connected sub-accounts" card with name + status, or "Not connected" |
| Project CRUD with soft delete, scoped by security rules | `/v1/projects` ([`projects/`](functions/src/projects/)); [`firestore.rules`](firestore.rules) |
| Server-side generation: bounded context, streaming, validated file operations, stored metadata | [`functions/src/generation/`](functions/src/generation/) (gate → plan-first stream → validate/repair → save + snapshot) |
| SSE endpoint with an event protocol | `POST /v1/projects/{id}/generations`: `meta` (with `protocol`), `stage`, `plan`, `file_start` / `token` / `file_end`, `heartbeat`, `done`, `error` |
| File tree, read, save manual edits | Browser reads files from Firestore live; `PUT /v1/projects/{id}/files` saves ([`files/`](functions/src/files/)) |
| Snapshot per generation, list, restore | Snapshots in Firestore; `POST /v1/projects/{id}/snapshots/{sid}/restore` ([`snapshots/`](functions/src/snapshots/)) |
| Three-panel workspace: chat, Monaco + file tree + tabs, live preview | shadcn-vue resizable panels; tokens stream into the editor, read-only while streaming |
| Preview with real HighLevel data | Sandpack iframe; the app reaches HighLevel only through our gateway (`POST /v1/gateway/{resource}/{operation}`) |
| Error handling: malformed output, interrupted streams, failed HighLevel calls | Repair rounds, then `partial` with valid files kept; the run survives a dropped connection; RFC 9457 problems everywhere |
| Deployed to Firebase, no secrets in source, `.env.example` | Secret Manager for secrets; [`.env.example`](.env.example) lists every setting |

**Bonus items**

| Bonus | Status |
|---|---|
| Iterative refinement | ✅ A follow-up prompt edits the existing files (context: current files + recent chat history). |
| Rate limiting on Cloud Function endpoints | ✅ Per user: 6 generations an hour, 20 a day. Per project: a gateway token bucket. Per user: `/v1/oauth/start`. Returns 429 + `Retry-After`. |
| Generated app handles HighLevel pagination | ✅ The gateway turns HighLevel's three cursor styles (`searchAfter`, `startAfterDate`, `lastMessageId`) into one `{ items, nextCursor }`; the generation rules tell the model to add "Load more". |
| Generation cancellation | ◐ A closed tab or dropped connection doesn't lose the run (the server finishes and saves), but there is no Stop button. |
| Diff view per generation | ❌ |
| Webhooks | ❌ |

**One deliberate deviation:** the brief says each user links one HighLevel location. Genesis lets a user connect several sub-accounts, and each project is bound to one for life (decision 6 below).

## HighLevel setup

1. Create a developer account at the HighLevel developer portal.
2. Create a **private** marketplace app with target **Sub-account**. Add these scopes (the defaults in [`config.ts`](functions/src/config.ts)): `contacts.readonly`, `contacts.write`, `conversations.readonly`, `conversations/message.readonly`, `conversations/message.write`, `calendars.readonly`, `calendars/events.readonly`, `calendars/events.write`, `locations.readonly`, `locations/customValues.readonly`, `locations/tags.readonly`. Generated apps only read today; the write scopes are registered for the planned write actions.
3. Add the redirect URIs:
   - deployed: `https://<project>.web.app/v1/oauth/callback`
   - local: `http://localhost:5000/v1/oauth/callback`

   The callback is served by the `api` Cloud Function through a Hosting rewrite. HighLevel then redirects to our own domain, and the OAuth browser-binding cookie (login-CSRF protection) is same-site. HighLevel rejects redirect URLs that contain "highlevel", so the Firebase project ID must not contain it either.
4. Copy the client ID and secret (the secret is shown once). For a **draft/test app**, also set `HL_APP_VERSION_ID` to the app's ID. Without `version_id` on the authorize URL, HighLevel's install page loops on "Please login".
5. Create the sandbox: **Testing → Create App Test Account**. Connect as a **sub-account admin**; other users are stopped on HighLevel's page. Add a few contacts and calendar appointments so the preview has data.
6. Secrets (deployed): `firebase functions:secrets:set HL_CLIENT_ID`, then the same for `HL_CLIENT_SECRET`, `PASS_SIGNING_SECRET` (≥ 32 bytes, e.g. `openssl rand -base64 48`) and `ANTHROPIC_API_KEY`.

Notes on HighLevel's developer experience from this build: [`docs/highlevel-dx-notes.md`](docs/highlevel-dx-notes.md).

## Local setup (Firebase emulators)

Prerequisites: Node 22, Firebase CLI, Java 21 (for the emulators).

```bash
npm ci --prefix functions && npm ci --prefix frontend
```

Env files (all gitignored; names and defaults in [`.env.example`](.env.example)):
- `frontend/.env.local`: the Firebase web config (`VITE_FIREBASE_*`). In dev the API base defaults to the Functions emulator, and Auth/Firestore to their emulators.
- `functions/.env.local`: `HL_REDIRECT_URI=http://localhost:5000/v1/oauth/callback`, `APP_BASE_URL=http://localhost:5173`, `HL_APP_VERSION_ID`. Also `GENERATION_MODEL_GENERATE` / `GENERATION_MODEL_REPAIR=claude-haiku-5-5` (local runs on Haiku cost about a cent).
- `functions/.secret.local`: `HL_CLIENT_ID`, `HL_CLIENT_SECRET`, `PASS_SIGNING_SECRET`, `ANTHROPIC_API_KEY`.

```bash
firebase emulators:start          # Auth 9099, Firestore 8080, Functions 5001, Hosting 5000, UI 4000
npm --prefix frontend run dev     # http://localhost:5173
```

On macOS, AirPlay Receiver also uses port 5000. Turn it off, because the local OAuth callback needs the Hosting emulator on 5000.

Checks:

```bash
npm --prefix functions run typecheck && npm --prefix functions run lint && npm --prefix functions test
npm --prefix functions run test:rules     # rules + Firestore-backed tests on the emulator
npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend test
npm --prefix functions run gen:types      # after changing openapi.yaml: regenerate types into both folders
```

## Architecture decisions

1. **Generation is a code-controlled workflow, not an agent loop.**
   - Gate: free rule checks plus per-user limits and spend caps, before any LLM call.
   - One streamed call that writes a `<plan>` first, then the files.
   - Validate with real compilers: `.vue` compiles, `.ts` parses, imports are on an allow-list, and only HighLevel functions that exist are called.
   - Repair the failing files, at most twice.
   - Save and snapshot in one transaction.

   *Trade-off:* less autonomy (no tool use, no self-exploration, no fixing its own runtime errors). In return, cost and latency are predictable (the demo prompt: about 36 s and $0.08 on Sonnet), every stage is unit-testable, and failures end in a known state (`partial` or `refused`), never a half-written project.
2. **A HighLevel gateway with a short-lived preview pass.** Generated apps never see HighLevel tokens. They call `POST /v1/gateway/{resource}/{operation}` with a pass our server signs: user, project, sub-account, only the functions the app's manifest uses, 1 h lifetime. The pass is revoked when the project's `passVersion` changes (every generation and restore). Then the gateway:
   - takes the sub-account from the pass, never from the params
   - checks the params against our spec of each HighLevel operation
   - allows only read operations

   *Trade-off:* an extra hop, and we own the HighLevel resilience. In return, tokens stay on the server and every call is checked, limited and audited.
3. **Spec-first, versioned API.** `openapi.yaml` is the source of truth:
   - a request validator rejects anything off-spec (unknown routes are 404)
   - types are generated into both folders, and CI fails if they're stale
   - errors are RFC 9457 problem+json everywhere, including the stream's `error` event
   - paths are `/v1`, the stream's first event carries `protocol`, and browser-read Firestore documents carry `schemaVersion` and only change additively

   *Trade-off:* every change starts in the spec, which is slower, but the contract can't drift and clients can evolve safely.
4. **Two channels for a long run.**
   - SSE carries the live view, with a 15 s heartbeat.
   - The Firestore generation record is the source of truth.
   - Files are applied only at the end, all or nothing.
   - The run finishes even if the tab closes (proven by a spike on the deployed function before building).

   *Trade-off:* after a refresh mid-run you see the stage and progress but not the streaming code, and there's no `Last-Event-ID` replay. In return there's no merge logic and no half-applied files.
5. **The browser reads Firestore directly; every write goes through the API.** Live listeners filter on `ownerId == uid`, and the rules reject any query that could return anything else (rules tests on the emulator). *Trade-off:* two access paths to secure (rules and API), but a live UI without polling and one place that validates writes.
6. **Several sub-accounts per user, each project bound to one for life.** Connections are stored server-only, one per user and sub-account. Generated code never passes a `locationId` (the gateway takes it from the pass) and lists calendars at runtime, so the same app can run in any sub-account. *Trade-off:* more data and UI than "one location per user", but it matches how agencies work.
7. **OAuth built for a hostile network.**
   - The `state` is HMAC-signed (uid, nonce, expiry) and its nonce is single-use.
   - A browser-binding cookie blocks login-CSRF: someone else's authorize link can't attach their sub-account to your account.
   - HighLevel refresh tokens are single-use, so refresh is single-flight under a Firestore transaction lock.
   - A failed refresh marks the connection `needs_reconnect`.

   *Trade-off:* a transaction per refresh, and the callback goes through a Hosting rewrite so the cookie works.
8. **Resilience on the HighLevel path.**
   - a timeout on every outbound call and an overall deadline per gateway call
   - reads retried with exponential backoff, full jitter and `Retry-After`; writes never retried
   - a circuit breaker per sub-account
   - a per-project token bucket in a Firestore transaction
   - one structured audit line per call, with personal data redacted

   *Trade-off:* the bucket is one document, so it slows down under heavy contention on one project, and breaker state lives in memory per function instance.
9. **Guardrails and budgets are configuration with defaults.**
   - The gate normalises text (NFKC, invisible characters stripped), caps its length and matches harmful and injection phrases.
   - The model can refuse and suggest a reworded prompt.
   - Project files, history and HighLevel metadata are wrapped as untrusted, and contact data is never sent to the LLM.
   - Limits: one run at a time per user, $0.75 per run, a $5 daily spend cap across all users.
   - Each run records tokens, cost and time to first token.

   *Trade-off:* the daily cap is soft under concurrency (the Anthropic workspace's monthly limit is the hard stop), and the limits add friction for heavy users.
10. **Sandpack preview, snapshots as append-only history.**
    - The in-browser bundler runs on its own origin, gets real data through the gateway, and keeps showing the last good version during a build.
    - Every generation creates a snapshot.
    - A restore creates a new snapshot, after first saving a manual snapshot of hand edits made since the last one.

    *Trade-off:* the bundler is hosted by CodeSandbox, there's no CSP inside the preview, and a preview restart is blank for about 10 s while it re-bundles. WebContainers would have needed cross-origin isolation headers and a commercial licence.

More decisions, known limitations and deferred work: [`docs/decisions.md`](docs/decisions.md).

## What I'd improve

1. **Evals (designed, not built for time).**
   - Two suites run against the real pipeline with fixture HighLevel metadata.
   - Functional: starter prompts, a follow-up edit, a vague prompt (assumptions must be listed), an unsupported API, "the Sales calendar" (looked up at runtime, never hard-coded).
   - Safety: off-topic, harmful, injection hidden in HighLevel metadata, a typo'd injection.
   - Code checks, not a judge: expected status, the validator passes, only allowed functions, no secrets or outside URLs, within budget.
   - Each run records tokens, cost, time to first token, duration, model, prompt-version hash and git commit, so Haiku vs Sonnet and prompt A/B can be compared. The safety gate is a forbidden-outcome rate of 0.
   - Then a cheap safety subset in CI, then an LLM judge for "does the app match the request". Full design in [`docs/decisions.md`](docs/decisions.md#evals-designed-deferred).
2. **Keep the pass out of the generated code.**
   - Today generated code can read its preview pass. The validator's checks are best effort; the gateway is the real boundary. The damage is bounded: reads only, ≤ 1 h, only the app's functions, only its sub-account.
   - Fix: a self-hosted bundler with a CSP `connect-src` limited to the API, or a postMessage bridge so the pass never enters the iframe.
   - Also a 15-minute pass with silent renewal.
3. **Metering and limits ready for monetization.**
   - Make the spend cap exact: reserve the per-run budget in the claim transaction and reconcile at the end.
   - Per-user rate limits on the write endpoints (create, save, restore) and a project-count cap.
   - Turn the per-run usage already recorded into per-tenant plans and billing.
   - Shard the counters at scale.
4. **Production hardening.**
   - Mark runs orphaned by a crashed instance as failed. Today the server lock expires after 10 min, but the record stays "running", which disables Send.
   - Cloud KMS envelope encryption for stored HighLevel tokens.
   - App Check.
   - Separate Firebase projects per environment.
   - Alerts on error rate and spend.
5. **Product.**
   - An editable plan step: the `<plan>` streams first but is read-only today. Let the user edit or approve it, then generate.
   - Write actions (create or tag contacts, add notes, book appointments) with safeguards. These were designed but deferred, so the build and the demo are read-only.
     - Writes are the risky path: generated code, buggy or steered by untrusted data, could change real CRM records.
     - They need layers we didn't have time to build and test: a rule that writes happen only on a user's click (never on load), a validator check for that, gateway checks of each payload against the spec, a stricter write rate limit, no retries with idempotency keys to stop duplicates, and write eval cases.
     - The write scopes are already registered on the HighLevel app.
   - A Stop button.
   - Cheaper follow-ups using exact-replace edits instead of full-file rewrites.
   - A per-generation diff view.
   - Publishing an app as a real HighLevel Custom Page.

## Deployment notes

**Firebase project setup (one time):**
- Blaze plan (Cloud Functions and Secret Manager need it), with a budget alert.
- Authentication: enable Email/Password.
- Firestore: create the database in `asia-south1` in production mode. Functions run in the same region.
- Secrets in Secret Manager, as listed under HighLevel setup.
- Non-secret function settings go in `functions/.env`, and the Firebase web config in `frontend/.env.local`.
- Artifact Registry cleanup policy: 1 day, so old function images don't pile up.

**Deploy (manual, from a branch whose PR passed CI and its hand checks):**

```bash
firebase deploy --only firestore:rules,firestore:indexes
firebase deploy --only functions     # builds functions/ first; one function: api (asia-south1, 512 MiB, max 10 instances)
firebase deploy --only hosting       # builds frontend/ first
```

Check afterwards: `GET /v1/health` returns `{"status":"ok"}`, and a request without a token gets a 401 problem+json.

**CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml), GitHub Actions on pull requests and pushes to `main`):
- functions: type-check, lint, unit tests, `lint:api` (Redocly), generated-types freshness
- frontend: lint, type-check, unit tests, build
- rules: Firestore rules and Firestore-backed tests on the emulator

Branch protection on `main` requires all three jobs. There's no CD: deploys are manual.

**Manual steps outside the repo:** the HighLevel app (redirect URIs, scopes, version ID), the sandbox and its test data, secrets, and Auth/Firestore enablement.

## More

- [`docs/decisions.md`](docs/decisions.md): key decisions with trade-offs, the eval design, known limitations, deferred work, the testing approach
- [`docs/ai-usage.md`](docs/ai-usage.md): how AI was used to build this and how its output was checked
- [`docs/highlevel-dx-notes.md`](docs/highlevel-dx-notes.md): HighLevel developer-experience notes
- [`docs/specs/`](docs/specs/): one spec per slice, with acceptance criteria tied to tests
- [`docs/verify-loom-path.md`](docs/verify-loom-path.md): the end-to-end checklist run on the deployed URLs
- Tests: 459 functions unit tests and 217 frontend unit tests, plus the rules and Firestore-backed tests on the emulator (run in CI). No live HighLevel or Anthropic calls in tests.
