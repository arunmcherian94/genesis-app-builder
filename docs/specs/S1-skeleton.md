# S1: Skeleton deploy and spikes

**Status:** Approved <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/skeleton`

## Goal
A deployed frontend on Firebase Hosting calls a deployed Cloud Function (`asia-south1`) and shows "health: ok". The four risky assumptions (streaming, work continuing after disconnect, Sandpack, HighLevel CORS) are tested on the real deployment, with written results, before any feature is built on them.

## Acceptance criteria
1. `GET /v1/health` returns `200 {"status":"ok"}`. — test: `functions/src/app.test.ts` › "GET /v1/health returns ok"
2. CORS allow-list: an allowed origin (Hosting, localhost, the Sandpack bundler origin) gets `Access-Control-Allow-Origin`; any other origin does not. The list is configuration (`CORS_ALLOWED_ORIGINS`, documented in `.env.example`). — test: `functions/src/app.test.ts` › "CORS allows listed origins" / "CORS rejects unlisted origin"
3. `https://genesis-app-builder-989e5.web.app` shows the page with **health: ok**, fetched from the function's own URL (not through Hosting); a failed call shows an error state. — test: `frontend/src/composables/useHealth.test.ts` › "ok" / "error" (+ hand step 1)
4. `firebase.json`: Hosting serves the frontend build; **the only rewrite to a function is `/v1/oauth/callback` → `api`** (D29), plus the single-page-app fallback `** → /index.html`; functions in `asia-south1` (`setGlobalOptions`). `firestore.rules` denies all client access (real rules come in S3/S4). — check: file review
5. ESLint runs in both folders (`npm run lint` in `frontend/` and `functions/`, D31); typecheck, lint and tests pass in both. — check: commands in the PR
6. `firebase emulators:start` starts Auth, Firestore, Functions and Hosting (Hosting on port 5000, the registered redirect port). — check: output in the PR
7. Spikes, each with a written result in `.notes/spikes-S1.md` (outcome, evidence, decision it settles):
   - (a) **Streaming:** `POST /v1/spikes/stream` sends a fake token every ~200 ms for 30 s (no LLM call). In the browser, from the deployed function, tokens arrive one by one, not all at the end.
   - (b) **Disconnect (D15i):** the same endpoint writes progress to `spikes/{runId}` in Firestore every 2 s. Close the tab at ~10 s; the document still reaches `completed` with all ticks. If it stops: fall back to a worker + relay (D15i), decided today.
   - (c) **Sandpack (D3):** a dev page renders a two-file Vue project in Sandpack (using the official framework-agnostic `@codesandbox/sandpack-client`) that fetches `/v1/health` from the deployed function and shows the result (proves CORS from the bundler's origin).
   - (d) **HighLevel CORS (D2):** one browser `fetch` to `https://services.leadconnectorhq.com/` from the deployed page; record whether the browser allows it.
8. Spike code is removed in the last commit before the PR (stays in history as evidence), so no unauthenticated endpoint that writes to Firestore stays deployed. — check: final commit + redeploy

## How to verify by hand
1. Open `https://genesis-app-builder-989e5.web.app` → the page shows **health: ok**.
2. DevTools → Network → the health request goes to the function's own `…cloudfunctions.net` (or `run.app`) URL, not `web.app/v1/...`.
3. (Before spike removal) Open `/spikes` → start the stream → tokens appear one by one for ~30 s.
4. Start the stream again, close the tab at ~10 s, wait 30 s → Firestore console → `spikes/{runId}` shows `status: completed`.
5. `/spikes` Sandpack panel → the embedded app shows "health: ok".
6. `firebase emulators:start` → the emulator UI lists Auth, Firestore, Functions and Hosting.
7. Read `.notes/spikes-S1.md` → a result and decision for each of (a)–(d).

## Prerequisites (one-time, on this machine)
- Firebase CLI (`npm install -g firebase-tools`) and **`firebase login`** (interactive, run by the user).
- Java 11+ for the Firestore emulator (e.g. `brew install openjdk@21`).
- Firestore database created in the console in `asia-south1` (if not done yet).
- AirPlay Receiver off if port 5000 gets taken (free right now).

## Out of scope
- `openapi.yaml`, request validator, auth, RFC 9457 errors, logger (S2). The 404 for unknown routes is S2.
- A WebContainers check (dropped, D3 update 6 Dec). Switch from Sandpack only if the spike shows it can't render a multi-file Vue + TS project that calls our API; fallback order srcdoc, then WebContainers.
- CI workflow (S9).

## Notes
- Relies on D2 (gateway), D3 (Sandpack), D15i (direct function URLs, disconnect risk), D26 (region), D29 (callback rewrite), D31 (lint).
- Scaffolds: `npm create vue@latest` (TypeScript, Vitest, ESLint, Prettier) and the shadcn-vue CLI, committed as their own `chore(...)` commits; `functions/` written by hand (small), Node 22 runtime.
- Function name: `api` (one Express app). Function timeout and the spike's duration and interval are configuration with defaults.
