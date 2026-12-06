# S3: HighLevel OAuth and connections

**Status:** Draft. The user authorised building before approval (6 Dec), so it is built on the leans marked **provisional** below. Review them before merging. <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/oauth` (stacked on `feat/auth`; the PR targets `main` after PR #3 merges)

## Goal
A signed-in user clicks **Connect a sub-account**, picks a sub-account on HighLevel's screen, and comes back to the dashboard, where that sub-account is listed as **connected** with its name. Tokens are stored server-only. The server can hand out a valid access token for any connection, refreshing it at most once at a time per connection, which matters because HighLevel refresh tokens are single-use. A sub-account whose refresh fails is marked **needs reconnect**, and connecting it again fixes it.

## Acceptance criteria
Tests stay lean: HighLevel is always mocked (recorded responses, no live calls). The Firestore emulator is used only for the rules tests and the refresh concurrency test, because those test Firestore's own behaviour (rules, transactions).

1. **Start:** `POST /v1/oauth/start` (signed in) returns `200 {authorizeUrl, browserBinding}`. The URL carries `response_type=code`, `client_id`, `redirect_uri`, the configured scopes (space-separated) and a signed `state`. It also records a one-time nonce. `browserBinding` is a one-time random value whose SHA-256 is inside the signed state (P11). A request with no token gets `401`. — test: `functions/src/oauth/oauth.test.ts` › "start returns the authorize URL" / "start needs a token"
2. **State checks:** the callback rejects a `state` that has a bad signature, has expired, or has already been used (replay). In each case there is no token exchange, and the browser is redirected to `/dashboard?connectError=invalid_state`. A callback whose `__session` cookie is missing or doesn't match the state's binding is redirected with `connectError=browser_mismatch`, also without an exchange (P11). Any other error on the callback path, including a request the validator rejects, still ends as a redirect, never a JSON error page. — test: `functions/src/oauth/state.test.ts` (sign / verify / expiry / tamper) · `oauth.test.ts` › "callback rejects forged state" / "expired state" / "replayed state" / browser binding tests
3. **Callback:** with a valid `state` and `code`, the server:
   - exchanges the code (mocked HighLevel);
   - fetches the sub-account name;
   - writes `hlConnections/{uid}_{locationId}` (tokens, server-only) and `users/{uid}/locations/{locationId}` (`locationName`, `status: connected`, `connectedAt`, `schemaVersion: 1`) together;
   - redirects to `/dashboard?connected=<locationId>`.

   Connecting the same sub-account again replaces the tokens and sets the status back to `connected`. The callback is also rejected (redirect with `connectError=<kind>`, nothing stored) when:
   - HighLevel returns a company-level token;
   - an 11th new sub-account would exceed the cap (`HL_MAX_CONNECTIONS_PER_USER`, default 10);
   - the user denied access;
   - the code is missing;
   - the code exchange fails.

   — test: `oauth.test.ts` › "callback stores the connection" / "reconnect replaces tokens" / "company token rejected" / "connection cap" / "denied or missing code" / "exchange failure"
4. **Token refresh, single-flight per connection:** `getAccessToken(uid, locationId)`:
   - returns the stored token while it is valid;
   - when it is expired, two concurrent calls make **exactly one** refresh call, and both get the new token;
   - an `invalid_grant` style failure (400/401) marks both documents `needs_reconnect`;
   - a network error or 5xx keeps `connected`, releases the lock and throws;
   - a crashed holder's lock expires on its own (`HL_REFRESH_LOCK_SECONDS`, which must exceed twice `HL_REQUEST_TIMEOUT_MS`; config check);
   - `invalid_client` / `unauthorized_client` is a configuration error, not a dead token: logged, status kept;
   - a connection that doesn't exist throws `not_connected`.

   — test: `functions/src/oauth/refresh.test.ts` · repo transaction tests on the Firestore emulator (state consumed once, connection cap)
5. **Rules:** the owner can read their own `users/{uid}/locations/*`; another user can't. `hlConnections` and `oauthStates` can't be read by anyone. Every client write is denied. — test: `functions/test/rules/firestore.rules.test.ts` (emulator; `npm --prefix functions run test:rules`)
6. **Dashboard:** a "Connected sub-accounts" card lists the user's sub-accounts live (Firestore listener, `useLocations`), each with its name and a status badge (connected / needs reconnect). It shows a "Not connected" empty state, and a **Connect a sub-account** button that calls `/v1/oauth/start`, stores the binding cookie and goes to HighLevel, but only to an https URL on an allowed host (`VITE_OAUTH_AUTHORIZE_HOSTS`). After the callback, a short message confirms the connection (naming it only if it is really in the list) or explains the error, and the query string is cleared. A failed listener can be retried. — test: `frontend/src/composables/useLocations.test.ts` · `frontend/src/composables/useConnect.test.ts`
7. **No secrets in logs:** the log lines from start, callback and refresh never contain an access token, refresh token, code, `state` or client secret. — test: `oauth.test.ts` › "logs carry no tokens" · `refresh.test.ts` › "logs carry no tokens"
8. **Live (user, after the secrets are set):**
   - connect the sandbox sub-account on the deployed URL → it appears as `connected` with its name;
   - record what HighLevel's token response contains (user type, `locationId`, `expires_in`, scopes) and whether the provisional settings P3, P4 and P5 are right (D22 follow-up, `.notes/highlevel-dx-notes.md`).

   — check: hand steps 4–7

## How to verify by hand
1. `npm --prefix functions run test:rules` → the rules tests pass on the emulator. `npm --prefix functions test` → everything passes.
2. Emulators plus `npm --prefix frontend run dev` → sign in → the dashboard shows "Connected sub-accounts: Not connected" and a **Connect a sub-account** button.
3. In the emulator UI → Firestore → add `users/<your uid>/locations/test` with `locationName: "Test"`, `status: "needs_reconnect"` → the card updates live with a "Needs reconnect" badge. Delete the document → back to "Not connected".
4. **(Needs the secrets, see Prerequisites.)** Deploy functions, then hosting → sign in on `https://genesis-app-builder-989e5.web.app` → **Connect a sub-account** → HighLevel's picker → choose **Genesis Test Location** → expect: back on the dashboard with "Connected: Genesis Test Location" and a **connected** badge.
5. Firestore console → `hlConnections/<uid>_<locationId>` exists with tokens, and `users/<uid>/locations/<locationId>` has the name and status. Neither is readable from the browser (step 1 covers this).
6. Connect the same sub-account again → still one entry, still connected (tokens replaced).
7. Cloud Logging → the `oauth` lines show `requestId`, uid and `locationId`, and no tokens, code or state.

## Prerequisites (user)
- **Secrets** (Secret Manager is free at this volume, but it's billable in principle, so it's the user's call):
  - `firebase functions:secrets:set HL_CLIENT_ID`
  - `firebase functions:secrets:set HL_CLIENT_SECRET`
  - `firebase functions:secrets:set STATE_SIGNING_SECRET`: any random 32+ byte value, e.g. `openssl rand -base64 48`.

  For the emulator, put the same three in `functions/.secret.local`. The function can't deploy until the deployed secrets exist.
- For a local connect: AirPlay Receiver off (port 5000), and `http://localhost:5000/v1/oauth/callback` registered on the HighLevel app (done, D29).

## Data shapes
```
hlConnections/{uid}_{locationId}   server only
  uid, locationId, companyId, accessToken, refreshToken, expiresAt (Timestamp), scopes (string[]),
  status: connected | needs_reconnect, connectedAt, updatedAt,
  refreshLockUntil (Timestamp | null), refreshLockId (string | null)
users/{uid}/locations/{locationId}  owner reads, server writes
  locationName (string | null), status: connected | needs_reconnect, connectedAt, updatedAt, schemaVersion: 1
oauthStates/{nonce}                 server only
  uid, expiresAt, usedAt (Timestamp | null)
```

## Out of scope
- Using the tokens. The gateway (S5) is the first caller of `getAccessToken`.
- Disconnect, a dedicated Reconnect button, and uninstall webhooks (D22: deferred).
- App-level token encryption: Firestore already encrypts at rest, and envelope encryption with Cloud KMS is noted as an improvement.
- A Firestore TTL policy to clean up used or expired `oauthStates` documents (tiny; deferred).
- PKCE: HighLevel's install flow doesn't support it (their docs).
- A rate limit on `POST /v1/oauth/start` (the S5 token bucket can cover it); each call writes one small document.
- **Known platform limit:** Cloud Functions' own request logs record the full callback URL, including the one-time `code` and `state`. Our logs never do (AC7). Both are single-use and the code expires in 5 minutes; the binding cookie means a leaked pair can't be finished from another browser.

## Provisional decisions (my leans; to review)
- **P1. The callback answers with redirects, not problem+json.** It is a browser navigation from HighLevel, so every outcome is a `302` to `/dashboard?connected=…` or `?connectError=<kind>`. Kinds: `invalid_state`, `browser_mismatch`, `denied`, `company_token`, `limit_reached`, `exchange_failed`. The detail is logged with the `requestId`.
- **P2. One-time state:** a signed `state` (HMAC-SHA256 over `{uid, nonce, exp}`; `STATE_SIGNING_SECRET`; lifetime `OAUTH_STATE_TTL_SECONDS`, default 600) plus a server-only `oauthStates/{nonce}` document that the callback consumes in a transaction, so a replayed state fails. The signature alone can't stop a replay.
- **P3. The authorize URL is built from configuration:**
  - `HL_AUTHORIZE_URL` (default `https://marketplace.gohighlevel.com/oauth/chooselocation`), plus `response_type`, `client_id`, `redirect_uri`, `scope` (`HL_SCOPES`, space-separated, defaulting to D29's 11 scopes) and `state`.
  - HighLevel's docs say to copy the app's "Installation URL" without listing its parameters, so this is **to verify on the live connect**.
- **P4. Token endpoint:** `POST https://services.leadconnectorhq.com/oauth/token`, form-urlencoded, with `user_type=Location` (`HL_TOKEN_URL`). The docs' reference page says form-urlencoded and its guide shows JSON; we use form and verify live.
- **P5. Sub-account name:** `GET /locations/{locationId}` with the `Version` header from `HL_LOCATIONS_API_VERSION` (default `2021-07-28`; the docs page lists `v3`; to verify live). If the name lookup fails, the connection is still stored with `locationName: null` and the UI shows the ID.
- **P6. Company-level tokens are rejected.** The app also allows agency installs (D29), but a project needs a sub-account token (D22).
- **P7. Refresh:**
  - Valid means `expiresAt − HL_TOKEN_REFRESH_SKEW_SECONDS` (default 300) is still in the future.
  - The lock is claimed in a transaction (`refreshLockUntil = now + HL_REFRESH_LOCK_SECONDS`, default 30, and a random `refreshLockId`). The HighLevel call happens outside the transaction; the result is written in a second transaction only if the lock ID still matches.
  - A caller that finds the lock held re-reads after a short backoff, up to the lock lifetime, then gets a `503` hl-upstream-error.
  - Never retried automatically: a refresh is a write on HighLevel's side and the refresh token is single-use.
- **P8. The Firestore emulator for the refresh concurrency test**, not a fake, because the transaction is the thing under test (the rules tests need the emulator anyway).
- **P9. The redirect target after the callback** comes from `APP_BASE_URL` (default `https://genesis-app-builder-989e5.web.app`; for dev, `http://localhost:5173` in `functions/.env.local`).
- **P10. The callback path allows unknown query parameters** (`x-eov-allow-unknown-query-parameters`), because HighLevel may add its own.
- **P11. Browser binding (added after review; fixes login CSRF, RFC 6749 §10.12).** Without it, an attacker could send a victim the attacker's own authorize link, and the victim's sub-account would be connected to the attacker's Genesis account. `/start` returns a one-time `browserBinding`; the web app stores it in a `__session` cookie (Path `/v1/oauth/callback`, SameSite=Lax, Secure, `VITE_OAUTH_BINDING_MAX_AGE_SECONDS`, default 600) before going to HighLevel. The callback runs on our Hosting domain (D29), so the cookie arrives, and it must hash to the value inside the signed state. A cookie was chosen over a second "complete" step: one round trip. `__session` because Firebase Hosting forwards only that cookie to functions.

## Notes
- Relies on D2 (tokens server-only), D15a (spec first), D15c (problems), D20 (data model, rules), D22 (several sub-accounts, cap 10, connect = reconnect, single-flight per connection), D29 (app, scopes, callback rewrite), D34.
- **HighLevel facts used** (from marketplace.gohighlevel.com docs, 6 Dec):
  - authorization codes expire after 5 minutes and are single-use;
  - the access token lasts about 24 h (`expires_in` 86399/86400);
  - **a refresh token is valid for up to a year or until used, and each refresh returns a new one** (rotation, which makes single-flight essential);
  - the token response includes `userType`, `locationId` (location tokens), `companyId`, `scope` (space-separated) and `refresh_token`;
  - the location name is at `location.name`.
- The callback reaches the function through the Hosting rewrite (D29), which is fine: it's a short request, well under the 60 s rewrite limit.
