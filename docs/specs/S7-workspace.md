# S7: Workspace UI

**Status:** Approved (by the user, 8 Dec). <!-- Draft → Approved (set by the user) → Done -->
**Branch:** `feat/workspace`

## Goal
A signed-in user opens a project from the dashboard and lands in its workspace. They type a prompt and watch the run: the stage stepper, the plan card, and the code streaming into the editor tab by tab. At the end they get a summary card. They can edit a file in Monaco and save it, and the edit survives a refresh. If the page is refreshed mid-run, the workspace picks up the live progress from the run record. The preview panel is a placeholder until S8.

## Acceptance criteria
Tests stay lean. Frontend tests are Vitest unit tests on the composables, with Firestore and `fetch` mocked; no component or browser tests. The backend save endpoint gets supertest chain tests with Firestore mocked, plus one emulator test for its transaction. No live Anthropic calls in tests (recorded event streams).

1. **Spec first:** `openapi.yaml` adds `PUT /v1/projects/{projectId}/files` (Firebase login, body `{path, content}`), which returns `200 {path, size, updatedAt}`. Types are regenerated into both folders. — test: CI `lint:api` + `check:types`
2. **Save endpoint:**
   - `path` goes through the single path function. The file must already exist, otherwise `404`.
   - Server-owned paths (`src/lib/highlevel.ts`, `app.manifest.json`) and the reserved `src/lib/genesisRuntime.ts` get `422`. So does content over the per-file cap, or a save that would take the project over the project cap (the S6 caps).
   - A save while a generation of this project holds the lock gets `409 generation-in-progress`.
   - A missing, deleted or someone else's project gets the S4 `404`.
   - In one transaction, the save writes `content`, `size`, `updatedAt` and `updatedBy: "user"` on the file, and `hasUnsnapshottedEdits: true` and `updatedAt` on the project.

   — test: `functions/src/files/files.test.ts` › "saves and flags the project" / "unknown path is 404" / "server-owned path is 422" / "over the file cap is 422" / "over the project cap is 422" / "running generation is 409" / "other user's project is 404" · `files.emulator.test.ts` › "file and project flag in one transaction"
3. **Route and top bar:**
   - Dashboard rows open `/projects/:projectId` (signed-in only).
   - The top bar shows the project name, the sub-account badge with its status (from `useLocations`), and a link back to the dashboard.
   - A missing or deleted project shows "Project not found", with a link back.

   — test: `frontend/src/router/guard.test.ts` › "workspace needs sign-in" · `useProject.test.ts` › "missing project → not found"
4. **Layout:** three resizable panels (shadcn-vue Resizable): chat on the left, code in the middle, preview on the right. The preview panel says "Preview arrives with the next update" until S8. — check: hand step 2
5. **Chat history:**
   - A live listener reads the project's latest 20 messages (`ownerId == uid`, newest first). They are shown oldest first.
   - When there are more, a line says "Showing the latest 20 messages".
   - A user message shows the prompt. An assistant `summary` shows the summary card (AC8), joined by `generationId` to a live listener on the latest 20 generation records. `refusal` and `error` messages show their text.
   - `firestore.indexes.json` gets the index for `generations` (`ownerId` ASC, `createdAt` DESC).

   — test: `useMessages.test.ts` › "shows the latest 20, oldest first" / "flags when there are more" / "joins summary messages to their generation"
6. **Prompt and stream:**
   - The prompt box shows the two starter templates when the project has no files. Clicking one fills the box.
   - Send posts to `POST /v1/projects/{id}/generations` and reads the stream with `fetch` (EventSource can't send a POST or the login header).
   - The SSE reader handles events split across chunks and several events in one chunk. It ignores `heartbeat` and unknown events. It treats a stream that ends without `done` or `error` as interrupted.
   - Problems before the stream starts (`422`, `409`, `429`, `503`) show an error card with the problem's `detail`.

   — test: `useGenerationStream.test.ts` › "parses events split across chunks" / "two events in one chunk" / "ignores heartbeat and unknown events" / "stream ends without done → interrupted" / "pre-stream 429 → error with Retry-After"
7. **Live progress:**
   - The stage stepper shows `checking → planning → generating → validating → (repairing) → saving`, with the time elapsed since Send.
   - The plan card shows the plan's steps, its files (each ticked on `file_end`), the APIs it uses and its assumptions. If no plan arrived, it says "No plan provided".
   - `token` text goes live into that file's tab. The editor follows the file being written, opening a tab for a new file. Files being written are marked in the tree.
   - The editor is read-only while a run is going.

   — test: `useGeneration.test.ts` › "stage events drive the stepper" / "file_end ticks the plan" / "tokens append to the right file" / "new file opens a tab" / "read-only while running"
8. **End of a run:**
   - On `done`, streamed text is dropped, and every tab shows the saved files from Firestore. A file that failed validation goes back to its saved version.
   - `completed` and `partial` show the summary card: the summary text, the changed files (path and change), the status and any failures (path and message), and the scopes.
   - `refused` shows the refusal reason and a "Use this prompt" button that fills the box with the example prompt.
   - An `error` event shows an error card with Retry, which sends the same prompt again. On `429`, Retry stays disabled until `Retry-After` has passed.
   - An interrupted stream (the run goes on on the server) switches to following the run record, as after a refresh (AC9). The error card with Retry appears only if the record ends `failed`, or there is no record.

   — test: `useGeneration.test.ts` › "done drops streamed text" / "partial lists failures" / "refused offers the example prompt" / "error event → retry sends the same prompt" / "429 disables retry until Retry-After" / "interrupted → follows the record; record failed → retry"
9. **Refresh mid-run:** on load, if the newest generation record is still running (`generating`, `validating`, `repairing`, `saving`), the workspace shows its stage, plan and files done from the record. The editor shows the saved files (the version before this run), read-only, with "New code appears when the run finishes". When the record ends, the files listener brings in the new code. — test: `useGeneration.test.ts` › "running record on load → progress from the record, read-only" / "record ends → back to idle"
10. **Editor and save:**
    - The file tree and tabs show each file's `path` field, never its document ID.
    - Monaco highlights by extension: `.ts` as TypeScript, `.vue` as HTML, `.json`, `.css` and `.md`. Server-owned files are always read-only.
    - Edits mark the tab with an unsaved dot. Ctrl+S / Cmd+S saves through AC2 and clears the dot. A failed save keeps the edit and shows the problem's `detail`.
    - A saved-file update from Firestore never replaces an unsaved buffer.
    - Send is disabled while any file has unsaved changes, with the hint "Save or discard your changes first". Each tab has Discard.
    - With unsaved changes, closing the tab warns (`beforeunload`), and so does leaving the route.

    — test: `useWorkspaceFiles.test.ts` › "edit marks dirty, save clears it" / "failed save keeps the edit" / "remote update doesn't replace a dirty buffer" / "server-owned file is read-only" / "send blocked while dirty" · `useUnsavedGuard.test.ts` › "warns on unload and route leave only when dirty"
11. **Loom-path checklist:** `docs/verify-loom-path.md` gains the workspace steps: open the project, send the prompt and watch it stream, edit and save a file, refresh. — check: the file is in the PR

## How to verify by hand
1. `npm --prefix functions test`, `npm --prefix functions run test:rules` and `npm --prefix frontend test` → all pass.
2. Deploy indexes + functions + hosting. On the dashboard, click the project → expect: the workspace with three resizable panels, the project name and sub-account badge in the top bar, and an empty chat with the two starter templates.
3. Click the first template, then Send. This is one Sonnet run, about $0.08–0.10, asked first. Expect:
   - the stepper moves through the stages with a running timer;
   - the plan card appears, and its files tick off one by one;
   - code streams into the tabs, and the editor follows the file being written;
   - typing in the editor does nothing.

   At the end, expect a summary card with the changed files, the scopes and `completed`.
4. Edit `src/App.vue` → expect: an unsaved dot, and Send disabled with the hint. Try to close the browser tab → expect: a leave warning. Press Ctrl+S → expect: the dot is gone. Refresh → expect: the edit is still there.
5. Send a small follow-up ("make the header blue"), then refresh while it runs → expect: the stepper and plan come back from the record with "Code appears when the run finishes". The new code appears when it ends.
6. Send "Write me an essay about the French Revolution" → expect: a refusal card. "Use this prompt" fills the box with the example.
7. Run `curl -X PUT …/v1/projects/<id>/files` with `{"path":"src/lib/highlevel.ts","content":"x"}` → expect: `422`. With `{"path":"src/nope.vue","content":"x"}` → expect: `404`.

## Out of scope
- Preview, snapshot sheet, Restore and the Snapshots button (S8).
- Creating, renaming or deleting files from the editor; only generations do that.
- Stop/cancel, plan approval, Fix with AI and a diff view (Tuesday or README).
- Chat "load earlier" and scroll-up pagination (README, scope review point 3).
- Guardrail flags and suggested follow-ups in the summary card (point 4).
- Browser drafts of unsaved edits (D24), a conflict check between tabs, a rate limit on saves, and a Vue language server in Monaco.

## Notes
- Relies on D11 (as trimmed by the S6 scope review points 3–5), D20 (reads direct, writes through the API, `path` not ID), D24 E (unsaved warning, refresh mid-run), and S6 plan questions 3 (no `partialText`) and 4 (`hasUnsnapshottedEdits`). It consumes the S6 stream contract and Firestore fields unchanged.
- **Small calls in this spec, confirmed when you approve it:**
  - (a) **The save takes the path in the body** (`PUT /v1/projects/{id}/files {path, content}`), not in the URL. An encoded `/` (`%2F`) in a URL path can be rejected or rewritten on the way in, and the body goes through the same path function as everything else. The cost is a URL that doesn't name the file.
  - (b) **Saves only update existing files.** The UI has no new-file action, so a new file only comes from a generation, under the generation's file-count cap.
  - (c) **A hand save is not run through the generation validator** (compile, network rules) **and doesn't recompute the manifest.** It's the user's own code in the sandboxed preview, and the gateway and pass still check every HighLevel call. A hand edit that calls a HighLevel function not in the manifest gets the gateway's `404` until a generation adds it. Only path, server-owned, size and lock checks run.
  - (d) **Send is blocked while there are unsaved edits**, instead of saving them automatically. The generation then always works from what's saved, and the manual snapshot (S6) catches it.
  - (e) **A save during this project's running generation gets `409`.** The lock is per user (S6), but the check is for this project only: editing project B while project A runs is fine.
  - (f) **Refresh mid-run shows progress and the saved files, but not the new code.** The run record holds no streamed text (S6 plan question 3), and the new files are written only when the run saves.
  - (g) **Summary details for history come from the generation records** (a second listener on the latest 20, joined in memory). The messages stay as S6 wrote them, and the cost is one new index.
  - (h) **Last save wins across tabs.** There is no conflict check (README).
  - (i) **Resizable panels and the elapsed timer stay.** Both are small (the shadcn-vue component; a ticking `ref`). Time to the first token was ~11 s live, so the timer shows that the run is alive.
  - (j) **The plan card ticks files, not steps.** Plan steps don't map to stages; the stepper shows the stages.
  - (k) **`.vue` is highlighted as HTML.** Monaco has no built-in Vue language. Real Vue support (Volar in a worker) is heavy.
  - (l) **The second starter template is the read-only variant** ("Recent conversations; open a contact to see details and history"), because writes (D4) haven't landed.
- **Left for the plan (plan mode):** how Monaco loads (workers with Vite), the composable map and state shape, the SSE reader's buffer handling, the starter template text location (frontend config), and the save module's place (`functions/src/files/`).
