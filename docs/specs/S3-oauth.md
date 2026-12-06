# S3: HighLevel OAuth and connections

**Status:** Draft. Built on provisional leans (6 Dec); every decision below was reviewed with the user on 7 Dec. Waiting for the user to set Approved. <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/oauth` (stacked on `feat/auth`; the PR targets `main` after PR #3 merges)

## Goal
A signed-in user clicks **Connect a sub-account**, picks a sub-account on HighLevel's screen, and comes back to the dashboard, where that sub-account is listed as **connected** with its name. Tokens are stored server-only. The server can hand out a valid access token for any connection, refreshing it at most once at a time per connection, which matters because HighLevel refresh tokens are single-use. A sub-account whose refresh fails is marked **needs reconnect**, and connecting it again fixes it.

## Acceptance criteria
Tests stay lean: HighLevel is always mocked (recorded responses, no live calls). The Firestore emulator is used only for the rules tests and the refresh concurrency test, because those test Firestore's own behaviour (rules, transactions).

1. **Start:** `POST /v1/oauth/start` (signed in) returns `200 {authorizeUrl, browserBinding}`. The URL carries `response_type=code`, `client_id`, `redirect_uri`, the configured scopes (space-separated), `version_id` when `HL_APP_VERSION_ID` is set (P3) and a random single-use `state`. Only the state's SHA-256 is stored (`oauthStates/{hash}`, with uid and expiry). `browserBinding` is the same value, which the web app puts in the `__session` cookie (P2). A request with no token gets `401`. — test: `functions/src/oauth/oauth.test.ts` › "start returns the authorize URL" / "start needs a token"
2. **State checks:** the callback rejects a `state` it never issued, one that has expired, or one already used (replay). In each case there is no token exchange, and the browser is redirected to `/dashboard?connectError=invalid_state`. A callback whose `__session` cookie is missing or not exactly equal to `state` is redirected with `connectError=browser_mismatch`, also without an exchange, and the state stays unused (P2). Any other error on the callback path, including a request the validator rejects, still ends as a redirect, never a JSON error page. — test: `functions/src/oauth/state.test.ts` · `oauth.test.ts` › forged / expired / replayed state and browser binding tests · `repo.test.ts` (emulator: consumed once, concurrent consumes)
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
6. **Dashboard:** a "Connected sub-accounts" card lists the user's sub-accounts live (Firestore listener, `useLocations`), each with its name and a status badge (connected / needs reconnect). It shows a "Not connected" empty state, and a **Connect a sub-account** button that calls `/v1/oauth/start`, stores the binding cookie and goes to HighLevel, but only to an https URL on an allowed host (`VITE_OAUTH_AUTHORIZE_HOSTS`). After the callback, a short message confirms the connection (naming it only if it is really in the list) or explains the error, and the query string is cleared. A failed listener can be retried. A hint under the button says connecting needs a HighLevel admin (sub-account or agency), because HighLevel refuses anyone else on its own page and never redirects back (AC8). — test: `frontend/src/composables/useLocations.test.ts` · `frontend/src/composables/useConnect.test.ts`
7. **No secrets in logs:** the log lines from start, callback and refresh never contain an access token, refresh token, code, `state` or client secret. — test: `oauth.test.ts` › "logs carry no tokens" · `refresh.test.ts` › "logs carry no tokens"
8. **Live (user, after the secrets are set):** connect a sandbox sub-account on the deployed URL → it appears as `connected` with its name. — check: hand steps 4–8

   Recorded on the local emulators with the live HighLevel app on 7 Dec (`.notes/highlevel-dx-notes.md`):
   - **Token response:** `access_token`, `refresh_token`, `refreshTokenId`, `token_type`, `expires_in` (86399), `scope`, `userType`, `companyId`, `locationId`, `userId`, `isBulkInstallation`. Tokens are JWTs of about 1.7k characters.
   - **P3–P5:** work as documented, plus `version_id` (P3). The token endpoint ignores `Version`.
   - **Token error body:** always `401 {"error":"UnAuthorized!","error_description":…}`, for example "Authorization code not found", "Invalid client credentials!", "Invalid refresh token". So the kind is read from `error_description` (P4).
   - **Same sub-account, two Genesis accounts:** the earlier tokens keep working (`GET /locations/{id}` → 200 for both), also when the installs are by different HighLevel users. A just-spent refresh token still worked about a minute later (an undocumented grace window); we don't rely on it.
   - **Who can connect:** an agency admin (the picker lists every sub-account; each pick is a separate connection) or a sub-account admin (only their sub-accounts). A sub-account user with role "User" is refused on HighLevel's page ("Only subaccount admins can authorize apps!"), with no redirect to us.
   - **Cancel** on HighLevel's install screen goes to HighLevel's app list, not to our callback; the browser's Back button returns to the dashboard with a working Connect button (`pageshow` reset). The abandoned `state` expires unused.

## How to verify by hand
1. `npm --prefix functions run test:rules` → the rules tests pass on the emulator. `npm --prefix functions test` → everything passes.
2. Emulators plus `npm --prefix frontend run dev` → sign in → the dashboard shows "Connected sub-accounts: Not connected" and a **Connect a sub-account** button.
3. In the emulator UI → Firestore → add `users/<your uid>/locations/test` with `locationName: "Test"`, `status: "needs_reconnect"` → the card updates live with a "Needs reconnect" badge. Delete the document → back to "Not connected".
4. **(Needs the secrets, see Prerequisites.)** Deploy functions, then hosting → sign in on `https://genesis-app-builder-989e5.web.app` → **Connect a sub-account** → HighLevel's picker → log in to HighLevel as an admin → choose **Spice Route – MG Road, Bangalore** → expect: back on the dashboard with "Connected: Spice Route – MG Road, Bangalore" and a **connected** badge.
5. Firestore console → `hlConnections/<uid>_<locationId>` exists with tokens, and `users/<uid>/locations/<locationId>` has the name and status. Neither is readable from the browser (step 1 covers this).
6. Connect the same sub-account again → still one entry, still connected (tokens replaced).
7. Cloud Logging → the `oauth` lines show `requestId`, uid and `locationId`, and no tokens, code or state.
8. Connect a second time and pick **Spice Route – Banjara Hills, Hyderabad** → two separate entries, both connected. Start a connect and press **Back** twice → the dashboard, with the Connect button usable again.

## Prerequisites (user)
- **Secrets** (Secret Manager is free at this volume, but it's billable in principle, so it's the user's call):
  - `firebase functions:secrets:set HL_CLIENT_ID`
  - `firebase functions:secrets:set HL_CLIENT_SECRET`

  For the emulator, put the same two in `functions/.secret.local`. The function can't deploy until the deployed secrets exist.
- **`HL_APP_VERSION_ID`** (not a secret: the app's ID) in `functions/.env` for the deploy and `functions/.env.local` for the emulator, both gitignored. Without it the draft app's install page never loads (P3).
- A HighLevel **admin** login for the sandbox (agency admin or sub-account admin).
- For a local connect: AirPlay Receiver off (port 5000), and `http://localhost:5000/v1/oauth/callback` registered on the HighLevel app (done, D29).

## Data shapes
```
hlConnections/{uid}_{locationId}   server only
  uid, locationId, companyId, accessToken, refreshToken, expiresAt (Timestamp), scopes (string[]),
  status: connected | needs_reconnect, connectedAt, updatedAt,
  refreshLockUntil (Timestamp | null), refreshLockId (string | null)
users/{uid}/locations/{locationId}  owner reads, server writes
  locationName (string | null), status: connected | needs_reconnect, connectedAt, updatedAt, schemaVersion: 1
  (one per sub-account; the dashboard lists them flat, as App Studio does, not grouped by agency)
oauthStates/{sha256(state)}         server only
  uid, expiresAt, usedAt (Timestamp | null)
```

## Out of scope
- Using the tokens. The gateway (S5) is the first caller of `getAccessToken`.
- Disconnect, a dedicated Reconnect button, and uninstall webhooks (D22: deferred).
- App-level token encryption: Firestore already encrypts at rest, and envelope encryption with Cloud KMS is noted as an improvement.
- A Firestore TTL policy on `oauthStates.expiresAt` to clean up used or expired states (a console setting, no code).
- Envelope encryption of tokens with Cloud KMS (README improvement).
- PKCE: HighLevel's install flow doesn't support it (their docs).
- A rate limit on `POST /v1/oauth/start` (the S5 token bucket can cover it); each call writes one small document.
- **Known platform limit:** Cloud Functions' own request logs record the full callback URL, including the one-time `code` and `state`. Our logs never do (AC7). Both are single-use and the code expires in 5 minutes; the binding cookie means a leaked pair can't be finished from another browser.

## Decisions (provisional leans, reviewed with the user on 7 Dec)
- **P1. The callback answers with redirects, not problem+json.** It is a browser navigation from HighLevel, so every outcome is a `302` to `/dashboard?connected=…` or `?connectError=<kind>`. Kinds: `invalid_state`, `browser_mismatch`, `denied`, `company_token`, `limit_reached`, `exchange_failed`. The detail is logged with the `requestId`. Errors raised before the handler (for example, a validator rejection) also end as `invalid_state` redirects. `denied` covers the standard OAuth `error` parameter; live, HighLevel's Cancel doesn't redirect back at all (AC8).
- **P2. `state` follows HighLevel's docs: a random single-use value, stored and compared exactly** (changed on review; it replaces the HMAC-signed state and `STATE_SIGNING_SECRET`).
  - `/start` creates 256 random bits and stores `oauthStates/{sha256(state)}` with uid and expiry (`OAUTH_STATE_TTL_SECONDS`, default 600). It returns the value as `browserBinding`, and the web app puts it in a `__session` cookie (Path `/v1/oauth/callback`, SameSite=Lax, Secure, `VITE_OAUTH_BINDING_MAX_AGE_SECONDS`).
  - The callback requires query `state` === cookie (constant-time compare), then consumes the document in a transaction (exists, unused, unexpired) and takes the uid from it.
  - The cookie binds the flow to the browser that started it. That fixes login CSRF (RFC 6749 §10.12): an attacker can't get a victim's sub-account bound to the attacker's Genesis account by sending them the attacker's link. A cookie is needed because there is no server session: Firebase sends the ID token as a header, and a redirect from HighLevel doesn't carry it. `__session` because Firebase Hosting forwards only that cookie to functions. This is the pattern Passport and NextAuth use.
  - Considered: a callback handled by the web app, which POSTs the code with the bearer token. Rejected: it needs different redirect URLs on the HighLevel app and reverses D29.
- **P3. Authorize URL, built from HighLevel's documented template:** `HL_AUTHORIZE_URL` (default `https://marketplace.gohighlevel.com/oauth/chooselocation`; the white-label host is `marketplace.leadconnectorhq.com`) with `response_type=code`, `client_id`, `redirect_uri`, `scope` (`HL_SCOPES`), `version_id` (`HL_APP_VERSION_ID`, optional) and `state`. The docs' Authorization page gives this template ("replace the client_id, redirect_uri, and scope"); the developer portal's "Installation URL" is the same URL pre-filled. Checked with the user on 7 Dec.
  - Live: a draft/test app also needs `version_id`. Without it HighLevel's page loops on "Please login" (its `installationDetails` call returns 400 "No integration found"). The developer portal's Installation URL includes it, but the docs' template doesn't.
  - Scopes: `locations/customValues.readonly`, not `customFields` (HighLevel rejects `locations/customFields.readonly` as an invalid scope).
- **P4. Token endpoint:** `POST https://services.leadconnectorhq.com/oauth/token`, form-urlencoded (the reference page), with `user_type=Location` and the `Version` header (`HL_API_VERSION`, default `v3`, the reference page). Errors come back as `401 {"error":"UnAuthorized!","error_description":…}` (live), so the client also reads `error_description`: "client credentials" means `invalid_client` (our configuration); any other 400/401 is `invalid_grant`. The description is logged, truncated to 120 characters (`hlDetail`).
- **P5. Sub-account name:** `GET /locations/{locationId}` with `Version: v3` (`HL_API_VERSION`), field `location.name`. If the lookup fails, the connection is still stored with `locationName: null`, and the UI shows the ID.
- **P6. Company-level tokens are rejected.** The app also allows agency installs (D29), but a project needs a sub-account token (D22).
- **P7. Refresh, single-flight per connection** (kept on review: two parallel preview calls with an expired token would otherwise spend the single-use refresh token twice).
  - Valid means `expiresAt − HL_TOKEN_REFRESH_SKEW_SECONDS` (default 300) is still in the future.
  - The lock is claimed in a transaction (`refreshLockUntil = now + HL_REFRESH_LOCK_SECONDS`, default 30, plus a random `refreshLockId`). The HighLevel call happens outside the transaction, and the result is written only if the lock ID still matches. The lock must outlast twice `HL_REQUEST_TIMEOUT_MS`, which is checked at startup.
  - A caller that finds the lock held waits with jittered backoff and re-reads, up to the lock lifetime, then gets a `503`.
  - Never retried automatically. A 400/401 with `invalid_client`/`unauthorized_client` is our configuration (logged, status kept); any other 400/401 → `needs_reconnect`; 5xx or a network error → status kept.
  - Considered: no lock, recovering on `invalid_grant` by re-reading. Rejected: the re-read can happen before the winner's write, and HighLevel doesn't document what happens on two concurrent refreshes.
  - Timing: the access token lasts about 24 h and the refresh token up to a year (single-use), so a refresh happens on the first HighLevel call after expiry (the gateway, S5), not at install.
- **P8. The Firestore emulator only for transaction and rules tests** (refresh concurrency, state consumption, connection cap). Everything else is mocked.
- **P9. The redirect target after the callback** comes from `APP_BASE_URL` (default `https://genesis-app-builder-989e5.web.app`; for dev, `http://localhost:5173` in `functions/.env.local`). HighLevel's docs don't cover this. It is never taken from the request (no open redirect).
- **P10. The callback path allows unknown query parameters** (`x-eov-allow-unknown-query-parameters`), because HighLevel may add its own. Every other path stays strict.
- **Same sub-account on two Genesis accounts:** allowed (connections are per user). Live, earlier tokens are not invalidated (AC8).

## Notes
- Relies on D2 (tokens server-only), D15a (spec first), D15c (problems), D20 (data model, rules), D22 (several sub-accounts, cap 10, connect = reconnect, single-flight per connection), D29 (app, scopes, callback rewrite), D34.
- **HighLevel facts used** (from marketplace.gohighlevel.com docs, 6 Dec):
  - authorization codes expire after 5 minutes and are single-use;
  - the access token lasts about 24 h (`expires_in` 86399/86400);
  - **a refresh token is valid for up to a year or until used, and each refresh returns a new one** (rotation, which makes single-flight essential);
  - the token response includes `userType`, `locationId` (location tokens), `companyId`, `scope` (space-separated) and `refresh_token`;
  - the location name is at `location.name`.
- The callback reaches the function through the Hosting rewrite (D29), which is fine: it's a short request, well under the 60 s rewrite limit.
