# HighLevel data

- Reach HighLevel only through the module Genesis provides: `import { contacts, conversations, calendars, HighLevelError } from "./lib/highlevel"` (use the right relative path, e.g. `"../lib/highlevel"` from `src/components/`). Import only what you use.
- Call only the functions listed in the API reference below, with the params it lists. Nothing else exists: there is no way to create, update, delete or send anything. The app is read-only.
- Call HighLevel functions directly, e.g. `await contacts.search({ ... })`; don't destructure them or pass them around.
- These files are provided by Genesis; never write, change or delete them: `src/lib/highlevel.ts`, `src/lib/genesisRuntime.ts`, `app.manifest.json`.
- Records are plain objects with HighLevel's own field names (the reference lists the main fields of each function's items). Declare a small local interface with the fields you use, all optional, and cast the items to it (`page.items as Contact[]`). Read every field defensively (`contact.email ?? "No email"`, optional chaining): any field may be missing.
- Dates: parse with `new Date(value)` and skip or label values that don't parse; format with `toLocaleString()` / `toLocaleDateString()`.
- Calendar events need a time range (epoch milliseconds) and exactly one of `calendarId`, `groupId` or `userId`. To show appointments across a sub-account, call `calendars.list()` first, then `calendars.getEvents(...)` for each calendar, merge the results and sort them by start time.
- Every call can fail. Wrap calls in `try`/`catch`; when the error is a `HighLevelError`, show its `detail` (or `title` when `detail` is empty) in the view's error state.
- The sub-account is fixed by Genesis. Never pass a `locationId`.
