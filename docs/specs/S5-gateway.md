# S5: HighLevel gateway (reads) + preview pass

**Status:** Approved (by the user, 7 Dec). <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/gateway`

## Goal
A generated app (later, inside the preview) can read real HighLevel data without ever holding a HighLevel token. The Genesis page asks for a short-lived **preview pass** for one project. The app sends that pass to `POST /v1/gateway/{resource}/{operation}`. The gateway checks the pass and the call against a spec file per HighLevel resource. It then calls HighLevel with the connection's token (refreshed when due), with a rate limit per project, read retries and a circuit breaker per sub-account. Each call writes one audit log line. Backend only: the preview that uses this lands in S8.

## Acceptance criteria
Tests stay lean: unit and API chain tests mock Firestore and HighLevel (recorded responses). The emulator is used only for the token-bucket transaction.

1. **Spec first:** `openapi.yaml` adds the following, and types are regenerated into both folders. — test: CI `lint:api` + `check:types`
   - `POST /v1/projects/{projectId}/preview-pass` (Firebase login) → `200 {pass, expiresAt, locationId, functions}`.
   - `POST /v1/gateway/{resource}/{operation}` with a `previewPass` bearer scheme (not the Firebase login). Its body is a generic JSON object; the per-operation checks come from the HighLevel spec files (D15a).
   - New problem kinds: `forbidden` (403), `rate-limited` (429), `hl-not-connected` (409), `hl-reconnect-required` (409), `hl-upstream-error` (502, or 503 with `Retry-After` when the breaker is open).
2. **HighLevel spec files** (`functions/src/highlevel/spec/{contacts,conversations,calendars}.ts`): one entry per read operation. Each gives the method, path, pinned `Version` header, required scope, a params JSON Schema (`additionalProperties: false`), the pagination style and the items field, copied from HighLevel's API reference (link in a comment). Operations: `contacts.search`, `contacts.get`, `conversations.search`, `conversations.getMessages`, `calendars.list`, `calendars.getEvents`. — test: `functions/src/highlevel/spec/spec.test.ts` › "every entry compiles with Ajv and names a configured scope"
3. **Preview pass:**
   - Issued only to the project's owner, for a non-deleted project whose sub-account is `connected` for this user. Otherwise: missing, foreign or deleted → the same `404` as S4; sub-account not connected → `409 hl-not-connected` naming the sub-account.
   - The pass is an HMAC-signed JWT (`PASS_SIGNING_SECRET`, Secret Manager) holding uid, projectId, locationId, allowed functions, the project's `passVersion`, a pass ID and an expiry (`PREVIEW_PASS_TTL_SECONDS`, default 3600).
   - The gateway rejects, with `401`, a missing, malformed, wrongly signed or expired pass, and one whose `passVersion` is older than the project's (deleted project → `401` too).

   — test: `functions/src/gateway/pass.test.ts` › "round-trips" / "rejects a tampered signature" / "rejects an expired pass" · `functions/src/gateway/gateway.test.ts` › "issues a pass to the owner" / "pass for a needs-reconnect sub-account is 409" / "old pass version is 401"
4. **Call checks, in order:** pass valid → function in the pass (else `403`) → known operation and params valid against its schema (else `422` with field errors) → the connection's stored `scopes` include the operation's scope (else `409 hl-reconnect-required` naming the scope) → rate limit → HighLevel. The gateway always sets `locationId` from the pass. A `locationId` in the params is rejected by the schema, so an app can't reach another sub-account. — test: `gateway.test.ts` › "function not in the pass is 403" / "bad params are 422" / "locationId in params is 422" / "missing scope is 409" / "contacts.search returns items"
5. **Rate limit:** a token bucket per project in Firestore (`rateLimits/{key}`, refilled inside a transaction; `GATEWAY_RATE_LIMIT_PER_MINUTE` with burst `GATEWAY_RATE_LIMIT_BURST`). Over the limit → `429` with `Retry-After` and `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` headers. The same bucket helper rate-limits `POST /v1/oauth/start` per user (S3 deferral). — test: `functions/src/lib/tokenBucket.test.ts` (refill and burst maths, pure) · `functions/src/lib/tokenBucket.emulator.test.ts` › "two concurrent takes never exceed the bucket" · `gateway.test.ts` › "over the limit is 429 with Retry-After"
6. **Resilience:**
   - Reads are retried on 429 and 5xx, up to `HL_READ_RETRY_MAX_ATTEMPTS` (default 3), with exponential backoff and full jitter. `Retry-After` is honoured, within an overall deadline (`GATEWAY_DEADLINE_MS`, default 10000). 4xx responses are never retried.
   - A circuit breaker per sub-account opens after `BREAKER_FAILURE_THRESHOLD` (default 5) consecutive 5xx or timeouts, fails fast with `503 hl-upstream-error` and `Retry-After` for `BREAKER_COOLDOWN_SECONDS` (default 30), then lets one trial call through.
   - Token errors map as: `not_connected` → `409 hl-not-connected`; `reconnect_required` → `409 hl-reconnect-required`; `busy` / `upstream` → `503`.
   - HighLevel's 401 → `409 hl-reconnect-required`; its 403 and 404 → `404` (a 403 means the record belongs to another sub-account, note f); its 400/422 → `422`; its 429 after retries → `503` with `Retry-After` (note g); timeouts, network errors and other statuses → `502`.

   — test: `functions/src/highlevel/retry.test.ts` (attempts, jitter bounds, Retry-After, deadline, no retry on 4xx) · `functions/src/highlevel/breaker.test.ts` (open, fail fast, half-open trial, other sub-accounts unaffected)
7. **Responses + audit:**
   - List operations return `{items, nextCursor}` (`nextCursor` is `null` when there is no next page); `get` operations return `{item}`.
   - Each call with a verified pass writes one `gateway` log line (a call with a bad pass is rejected before any claims exist; the request log records its `401`): requestId, passId, uid, projectId, locationId, function, HighLevel status, attempts, duration, outcome. Params go in redacted (free-text search is logged as its length only), and there is never a token, the pass or a response body.

   — test: `gateway.test.ts` › "list is normalised with nextCursor" / "audit line has no personal data or token"
8. **Live:** deployed, with the real sandbox sub-account. `contacts.search` through the gateway returns the sandbox contacts, and `calendars.getEvents` returns events. — check: hand steps 3–4

## How to verify by hand
1. `npm --prefix functions test` and `npm --prefix functions run test:rules` → all pass.
2. Set `PASS_SIGNING_SECRET` in Secret Manager, then deploy functions (and rules, if they change).
3. With your ID token, call `curl -X POST …/v1/projects/<id>/preview-pass` → expect `200` with a pass and the six function names. Then call `curl -X POST …/v1/gateway/contacts/search -H "Authorization: Bearer <pass>" -H "Content-Type: application/json" -d '{"query":""}'` → expect `200 {items:[…], nextCursor}` with the sandbox contacts.
4. `calendars/list` (same headers, `-d '{}'`), then `calendars/getEvents` with a calendar ID and a start/end range → expect `200` with the sandbox appointments (or `items: []`).
5. Call `contacts/search` with your Firebase ID token instead of the pass → expect `401` with the detail "A valid preview pass is required…". Change one character of the pass → expect `401`.
6. Send `{"locationId":"x"}` to `contacts/search` → expect `422` naming `locationId`.
7. With `GATEWAY_RATE_LIMIT_PER_MINUTE=3` and `GATEWAY_RATE_LIMIT_BURST=3` in the emulator, call the gateway 5 times quickly → expect `429` with `Retry-After`.
8. In Cloud Logging, filter `jsonPayload.message="gateway"` → one line per call with passId and function, and no token, email, phone or search text in clear.

## Out of scope
- Write operations and their safeguards (D4, Tuesday).
- The `highlevel.ts` module inside generated apps and the prompt's API reference built from the spec files (S6). The preview fetching a pass and the "session expired" message (S8).
- Pass renewal (cut, D25: 1-hour pass, README). Bumping `passVersion` on regeneration (S6) and on sign-out (deferred).
- An audit collection in Firestore (D4, with writes). For reads, the audit log line is the record (D21).
- Sharded counters or Redis for hot buckets (README, D15d).

## Notes
- Relies on D2, D12 (pass, revocation, locationId from the pass), D15a/c/d/e/g, D20 (`rateLimits` server-only), D21 (one log line per gateway request), D22 (connection by uid + locationId) and the S3 review (the scope check reads the stored `scopes`; `/start` rate limit moved here).
- **Small calls in this spec, confirmed when you approve it:**
  - (a) **Allowed functions before a manifest exists.** The manifest (D1) is written by generation in S6. Until a project has one, its pass allows every read operation in the spec files. S6 narrows the pass to the manifest's list. Reads only, so the wider list exposes nothing beyond read access to the project's own sub-account.
  - (b) **Circuit breaker state lives in memory per function instance**, not in Firestore. That's no extra read per call; the cost is that each instance (at most 10) counts failures on its own, so a failing sub-account trips slightly later. Listed as a known limitation in the README.
  - (c) **Status codes:** sub-account not connected / needs reconnect → `409` (a state the user can fix by reconnecting), not `403`. Function not in the pass → `403`. A bad or expired pass → `401`.
  - (d) **HighLevel's 401 on a call** (token revoked inside HighLevel) maps to `409 hl-reconnect-required` without changing the connection's status. Only a failed refresh marks the connection `needs_reconnect` (as built in S3).
  - (e) **The breaker counts only 5xx and timeouts**, not 429. A 429 means HighLevel's rate limit, and is handled by the retry policy's `Retry-After`.
- **Decided after the review (by the user, 7 Dec):**
  - (f) **HighLevel's 403 → `404`**, not "reconnect". The gateway checks the connection's scopes before calling, so a 403 from HighLevel means the record isn't in this sub-account (e.g. a contact ID from another location). Showing "reconnect" would send the user to reconnect a healthy connection.
  - (g) **HighLevel's 429, still failing after retries → `503 hl-upstream-error` with `Retry-After`** (HighLevel's value, else the retry policy's max delay). A `502` would drop the wait; a `429` would look like our own per-project limit.
  - Responses expose `Retry-After` and the `RateLimit-*` headers to the browser (CORS), so the generated app in the preview can back off.
