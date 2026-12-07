# S8: Preview + snapshots/restore

**Status:** Approved (by the user, 8 Dec). <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/preview`

## Goal
The workspace's right panel runs the project's saved app in Sandpack, against the project's real HighLevel sub-account through the gateway. It reloads after every run, hand save and restore, and keeps showing the last saved version while a run is going. A Snapshots sheet lists the project's snapshots, and Restore brings back any of them as a new snapshot. Hand edits are snapshotted first, so a restore never loses them.

## Acceptance criteria
Tests stay lean, as in S7. Frontend tests are Vitest unit tests on composables and pure helpers, with Firestore, `fetch` and the Sandpack client mocked; no component or browser tests. The restore endpoint gets supertest chain tests with Firestore mocked, plus emulator tests for its transaction.

1. **Spec first:** `openapi.yaml` adds `POST /v1/projects/{projectId}/snapshots/{snapshotId}/restore` (Firebase login, no body). It returns `200 {snapshotId, restoredFrom, manualSnapshotId, passVersion}`. The `files.updatedBy` value `restore` is added (additive). Types are regenerated into both folders. — test: CI `lint:api` + `check:types`
2. **Restore endpoint:**
   - A missing, deleted or someone else's project gets the S4 `404`. So does a snapshot ID that isn't in this project.
   - A restore while a generation of this project holds the lock gets `409 generation-in-progress`.
   - A snapshot whose `format` isn't `inline-v1` gets `422`.
   - Everything happens in one transaction that reads the project, its files and the snapshot at commit time:
     1. if `hasUnsnapshottedEdits` is true, a `manual` snapshot of the files as they are;
     2. the project's files become the snapshot's files: files not in the snapshot are deleted, the others are written with `updatedBy: "restore"`;
     3. the server-owned `src/lib/highlevel.ts` and `app.manifest.json` are rewritten from today's module and a scan of the restored files, as the S6 save does;
     4. a `restore` snapshot of the result, with `restoredFrom`;
     5. on the project: `latestSnapshotId`, `passVersion + 1`, `manifestFunctions` from the scan, `hasUnsnapshottedEdits: false`, `updatedAt`.

   — test: `functions/src/snapshots/snapshots.test.ts` › "restores and returns the new snapshot" / "unknown snapshot is 404" / "other user's project is 404" / "running generation is 409" / "unknown format is 422" · `snapshots.emulator.test.ts` › "hand edits get a manual snapshot first" / "files not in the snapshot are deleted" / "server-owned files and manifest rebuilt" / "passVersion bumps and the edit flag clears"
3. **Preview files:** the host builds Sandpack's files from the project's saved files (the Firestore listener, never streamed text). It adds a fixed `package.json` (`vue` and the S1 spike's toolchain), `public/index.html` with `<div id="app">`, and `src/lib/genesisRuntime.ts` exporting `runtime = {apiBase, pass, locationId}` from the current pass. `src/lib/genesisRuntime.ts` from the project, if one were ever there, is replaced by the host's. — test: `frontend/src/components/workspace/previewFiles.test.ts` › "adds the host files" / "runtime holds apiBase, pass and location" / "host runtime wins over a project file"
4. **Pass lifecycle:**
   - Opening a project that has files fetches a pass (`POST /v1/projects/{id}/preview-pass`) and starts the preview.
   - When the project's `passVersion` changes (after a run or a restore), the host fetches a new pass and reloads the preview. The old pass is rejected by the gateway by then.
   - When the pass's `expiresAt` passes, the preview is replaced by "Preview session expired" with a Refresh button. Refresh fetches a new pass and reloads.
   - `409 hl-not-connected`, or the sub-account's status `needs_reconnect`, shows "This project's sub-account needs to be reconnected" with a link to the dashboard, and no preview.
   - Any other pass error shows the problem's `detail` with Retry.

   — test: `usePreview.test.ts` › "fetches a pass and starts" / "passVersion change → new pass and reload" / "expiry → expired state; refresh recovers" / "hl-not-connected → reconnect state" / "needs_reconnect status → reconnect state without a pass call" / "other error → retry"
5. **Preview updates:**
   - A project with no files shows "Your app appears here after the first run".
   - A change to the saved files (hand save, run end, restore) updates the running preview, debounced.
   - While a run is going the preview keeps the last saved version. Files change only when the run saves, so this needs no extra state.
   - Compile and runtime errors show in Sandpack's own error screen; there is no custom banner.
   - The preview panel's header shows the sub-account name and a Refresh button.

   — test: `usePreview.test.ts` › "no files → empty state, no pass call" / "saved files change → sandbox updated once after the debounce" / "running generation doesn't touch the preview"
6. **Snapshots sheet:**
   - A Snapshots button in the top bar opens a sheet (shadcn-vue Sheet) listing the latest 20 snapshots, newest first, from a live listener (`ownerId == uid`) that runs only while the sheet is open.
   - Each row shows the source (Generation, Manual or Restore), the time, the file count, and for a generation snapshot the first line of its run's summary when the run is among the loaded records. The project's `latestSnapshotId` is marked "Current".
   - `firestore.indexes.json` gets the index for `snapshots` (`ownerId` ASC, `createdAt` DESC).

   — test: `useSnapshots.test.ts` › "latest 20, newest first" / "labels and current marker" / "listener stops when the sheet closes" · `firestore.rules.test.ts` › "owner's snapshots query passes"
7. **Restore in the UI:**
   - Restore asks first: "Restore this version? Your current files are kept as a snapshot first."
   - Restore is disabled while a run is going, and while any file has unsaved changes ("Save or discard your changes first").
   - On success the editor shows the restored files from the files listener, tabs of files that no longer exist close, and the preview reloads (AC4). On failure the sheet shows the problem's `detail`.

   — test: `useSnapshots.test.ts` › "restore posts and reports success" / "blocked while running or dirty" / "failure keeps the sheet with the detail"
8. **Loom-path checklist:** `docs/verify-loom-path.md` gains the preview and restore steps: real data in the preview, edit and save → preview updates, restore an earlier snapshot, restore the manual snapshot. — check: the file is in the PR

## How to verify by hand
Preview with real data only works on the deployed URLs: Chrome blocks the Sandpack page from calling `127.0.0.1` (S1 spike).

1. `npm --prefix functions test`, `npm --prefix functions run test:rules` and `npm --prefix frontend test` → all pass.
2. Add two or three appointments in the HighLevel sandbox calendar for the next few days. Deploy indexes + functions + hosting. Open the project built with the Loom prompt → expect: the preview renders the app with the sandbox's contacts and the upcoming appointments; the header shows the sub-account name.
3. Edit the page title in `src/App.vue` and press Ctrl+S → expect: the preview shows the new title within a few seconds.
4. Open Snapshots → expect: the list with source, time and file count, and the latest marked "Current". Restore the snapshot before it and confirm → expect: two new rows (a Manual one with your edit, then a Restore), the editor and preview show the older version.
5. Restore the Manual snapshot → expect: your title edit is back in the editor and the preview.
6. With unsaved changes in a tab → expect: Restore disabled with the hint.
7. On the emulators with `PREVIEW_PASS_TTL_SECONDS=60`, open a project with files and wait a minute → expect: "Preview session expired"; Refresh brings the preview back.
8. `curl -X POST …/v1/projects/<id>/snapshots/nope/restore` with a login token → expect: `404` problem+json.

## Out of scope
- A "Save snapshot" button; manual snapshots happen only before a run or a restore (D20 9b).
- Snapshot pruning, deduplication and a diff between snapshots (README).
- Silent pass renewal before expiry (D25: one-hour pass, Refresh after).
- Our own content security policy inside the preview: Sandpack's iframe is on CodeSandbox's origin, so the preview's `connect-src` can't be limited to the API (README).
- A chat message for a restore, and a rate limit on restores.
- Write actions in generated apps (D4).

## Notes
- Relies on D3 (Sandpack, vue-cli template, no `import.meta.env`), D12 + S5 (preview pass, narrowed to the manifest's functions; old `passVersion` → `401`), D20 9b and point 1 (snapshot per generation and restore, manual first, `inline-v1`), D25 (one-hour pass, no renewal), S6 plan question 5 (host-written `genesisRuntime.ts`, never saved) and the S6 scope review point 5 (Sandpack's own error screen).
- **Small calls in this spec, confirmed when you approve it:**
  - (a) **Restore is `POST …/snapshots/{snapshotId}/restore`**, an action on the snapshot, answered with the new snapshot. The cost is a verb in the path; a `POST /snapshots {restoreFrom}` would read worse.
  - (b) **Restore rebuilds the server-owned files** (`highlevel.ts`, `app.manifest.json`) instead of copying them from the snapshot, so a restored app always matches today's gateway, and `manifestFunctions` matches the restored code.
  - (c) **Restore doesn't check the project size cap.** It goes back to a state that existed and passed the cap then.
  - (d) **Restored files carry `updatedBy: "restore"`** (a new, additive value), so they're told apart from hand saves and generations.
  - (e) **Restore is blocked while there are unsaved edits**, as Send is (S7 call d), so the manual snapshot always holds what the user sees.
  - (f) **The snapshot list is a browser listener on the full documents, latest 20, only while the sheet is open.** Each document carries its files (~50 KB typical), so an open sheet downloads up to ~1 MB. README: a metadata-only list (a server endpoint with a field mask, or a separate index document) is the fix at scale.
  - (g) **The preview always runs the saved files**, never streamed text, so "keep the last good version during a run" is free. The cost: a saved version that fails to compile shows Sandpack's error screen until it's fixed or restored.
  - (h) **The preview follows `passVersion` from the project listener** and fetches a new pass when it changes, instead of waiting for a `401` from inside the iframe, which the host can't see.
  - (i) **Expiry is a host timer on `expiresAt`** that swaps the preview for "Preview session expired" + Refresh, for the same reason.
  - (j) **The sheet shows a generation's summary line from the loaded run records** (S7's listener on the latest 20). Older snapshots show only source, time and file count.
- **Left for the plan (plan mode):** the Sandpack client setup (`loadSandpackClient`, template, `updateSandbox` vs reload), the exact `package.json` and entry wiring for `src/main.ts` in the vue-cli template, the debounce time (config), the composable map, and the restore module's place (`functions/src/snapshots/`, sharing the S6 save helpers).
