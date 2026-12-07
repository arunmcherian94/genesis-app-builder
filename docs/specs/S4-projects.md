# S4: Projects

**Status:** Approved (by the user, 7 Dec). <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/projects`

## Goal
A signed-in user creates a project bound to one of their connected sub-accounts, sees it appear live in the dashboard list with its sub-account badge, renames it and deletes it (soft delete). All writes go through the API. The browser reads its own projects straight from Firestore.

## Acceptance criteria
Tests stay lean: the unit and API chain tests mock Firestore. The emulator is used only for the rules tests and the create transaction.

1. **Spec first:** `openapi.yaml` adds `POST /v1/projects`, `GET /v1/projects`, `GET /v1/projects/{projectId}`, `PATCH /v1/projects/{projectId}` and `DELETE /v1/projects/{projectId}`, plus `Project`, `ProjectCreate` and `ProjectUpdate` schemas. `name` is 1–80 characters and trimmed. `description` is 0–500 characters and optional. `locationId` must match `^[A-Za-z0-9]{1,64}$`. `ProjectUpdate` allows only `name` and `description`, needs at least one of them, and rejects any other property. Types are regenerated into both folders. — test: CI `lint:api` + `check:types`
2. **Create:** `POST /v1/projects` returns `201` with the project and a `Location` header. It writes `projects/{id}` with `ownerId`, `name`, `description` (default `""`), `locationId`, `deletedAt: null`, `passVersion: 1`, `latestSnapshotId: null`, `schemaVersion: 1`, `createdAt` and `updatedAt`. The project is created in a transaction that reads `users/{uid}/locations/{locationId}`. If that document is missing or its status isn't `connected`, the request gets `422` naming `locationId`, and nothing is written. — test: `functions/src/projects/projects.test.ts` › "create stores the project" / "create rejects an unknown sub-account" / "create rejects a needs-reconnect sub-account"
3. **Contract edges:** a request with no token gets `401`. A `PATCH` with `locationId`, `ownerId` or any other unknown field gets `422` with field errors. So does an empty `PATCH` body, a blank name or a name over 80 characters. — test: `projects.test.ts` › "needs a token" / "PATCH rejects locationId" / "PATCH rejects an empty body" / "create rejects a blank name"
4. **Read, rename, delete:** `GET /v1/projects` lists the caller's non-deleted projects, newest first, capped at `PROJECTS_LIST_LIMIT` (default 100). `GET` / `PATCH` / `DELETE` on a project that doesn't exist, is someone else's or is soft-deleted all get the same `404` (so nobody can probe for other users' IDs). `PATCH` changes only the given fields and bumps `updatedAt`. `DELETE` sets `deletedAt` and `updatedAt` and returns `204`. The document is kept. — test: `projects.test.ts` › "list returns own projects" / "other user's project is 404" / "rename" / "delete soft-deletes" / "deleted project is 404"
5. **Rules + index:**
   - The owner can get their own non-deleted project, and can list with `ownerId == uid && deletedAt == null`.
   - The rules reject a list without the `deletedAt` filter, a get of a soft-deleted project, any read by another user, and any client write.
   - The owner can read project children (`projects/{id}/{collection}/{doc}`) through the copied `ownerId` (D20 point 3). Another user can't.
   - `firestore.indexes.json` gets the composite index (`ownerId`, `deletedAt`, `createdAt` desc).

   — test: `functions/test/rules/firestore.rules.test.ts` › `projects` block
6. **Dashboard:**
   - A "Projects" card lists projects live (`useProjects`, a Firestore listener with the AC5 query). Each row shows the name, the description, and a sub-account badge. The badge name is joined from `useLocations`; "needs reconnect" is shown on the badge, and "Unknown sub-account" if the location is missing.
   - **New project** opens a dialog: name, description, and a required sub-account dropdown with no default that lists only `connected` sub-accounts. With none connected, it says "Connect a sub-account first" and Create is disabled.
   - Row actions are **Rename** (a dialog) and **Delete**, which needs confirming in an alert dialog.
   - API errors show the problem's `detail`. A failed listener can be retried.

   — test: `frontend/src/composables/useProjects.test.ts` · `frontend/src/composables/useProjectActions.test.ts` (create/rename/delete call the right endpoints, map errors, and manage pending state)
7. **Loom-path checklist:** `docs/verify-loom-path.md` exists, with numbered steps and expected results for sign up → connect → create project. Later slices extend it. — check: the file is in the PR

## How to verify by hand
1. `npm --prefix functions test` and `npm --prefix functions run test:rules` → all pass. `npm --prefix frontend test` → all pass.
2. Deploy rules + indexes + functions + hosting (done 7 Dec) → sign in on `https://genesis-app-builder-989e5.web.app` with a connected sub-account → expect: a "Projects" card with an empty state and a **New project** button.
3. **New project** → the dropdown lists only connected sub-accounts and has nothing selected; Create is disabled until a name and a sub-account are chosen → create "Contact dashboard" → expect: it appears in the list within a second or two, with the sub-account badge and no page reload.
4. Open the same dashboard in a second tab, then rename the project in the first (row menu → Rename → Save) → expect: the second tab updates live, and the first tab still responds to clicks after the dialog closes.
5. Run `curl -X PATCH …/v1/projects/<id>` with `{"locationId":"x"}` and your ID token → expect: `422` problem+json with a field error for `locationId`.
6. Open Delete from the row menu and press Cancel, then click elsewhere → expect: the page still responds. Delete again and confirm → expect: it disappears from both tabs. In the Firestore console, the document still exists with `deletedAt` set.
7. Sign in as a second user → expect: an empty project list. `GET /v1/projects/<first user's id>` with the second user's token → `404`.

## Out of scope
- Opening a project (the workspace route comes in S7). Rows aren't clickable yet.
- Files, snapshots and generations under a project (S6–S8). Only their read rule lands here.
- Restoring a soft-deleted project, and the cleanup job for deleted ones (deferred, D20).
- Pagination of `GET /v1/projects` beyond the cap, a per-user project cap, a rate limit on project writes, and idempotency keys on create.
- Changing a project's sub-account (never allowed, D22).

## Notes
- Relies on D20 (data model, rules don't filter, copied `ownerId`), D22 (required immutable `locationId`), D34 (validator 400 → 422) and D12 (`passVersion`).
- **Small calls in this spec, confirmed when you approve it:**
  - (a) Only `connected` sub-accounts can be chosen for a new project. `needs_reconnect` ones are refused, because a new project couldn't preview anyway.
  - (b) `DELETE` on an already-deleted project gets `404`, not a second `204`. A deleted project doesn't exist as far as the API is concerned.
  - (c) The list has a simple cap with no cursor. The browser reads Firestore directly; the API list exists for API clients and tests.
  - (d) The name and description limits live in `openapi.yaml`, as part of the contract, not in env config. The list cap is env config.
