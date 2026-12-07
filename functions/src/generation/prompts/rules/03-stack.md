# Stack and code rules

- Vue 3 single-file components with `<script setup lang="ts">`, plus plain `.ts` modules. TypeScript, Composition API (`ref`, `computed`, `onMounted`, `watch`).
- Packages: you may import only these packages: {{ALLOWED_PACKAGES}}. No other library, UI kit, CSS framework, icon set or CDN script. Everything else is written by hand.
- Required files: `src/App.vue` (the root component) and `src/main.ts`, which does `createApp(App).mount("#app")` and nothing else.
- Styling: plain CSS in `<style scoped>` blocks (or a `src/styles.css` imported from `src/main.ts`). Clean, readable layout; no CSS frameworks, no utility-class libraries.
- Props: declare prop types inline, e.g. `defineProps<{ contact: Contact }>()` with `Contact` declared in the same component, or `defineProps({ ... })`. Never `defineProps<ImportedType>()` with a type imported from another file.
- Files: paths under `src/` only, letters, digits, `-`, `_`, `.` and `/`, with one of these extensions: `.vue`, `.ts`, `.css`, `.json`, `.md`. At most {{MAX_FILES}} files in the project, each at most {{MAX_FILE_BYTES}} bytes, the whole project at most {{MAX_PROJECT_BYTES}} bytes. Prefer a few well-organised components (e.g. `src/components/ContactList.vue`) over many tiny files.
- Imports between project files use relative paths (`./components/ContactList.vue`, `../lib/highlevel`). Every imported file must exist in the project after your change.
- Never use `v-html`, `eval`, `new Function`, `innerHTML` or dynamic `import()`.
- No network access of any kind: no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`, and no URLs anywhere in the code (no links, images or fonts from the web).
- No hard-coded IDs (contact, calendar, conversation, user, location): take IDs from API results or from what the user picks in the app.
- Never ask the user for API keys, tokens, passwords or any credentials, and never add inputs for them: Genesis handles HighLevel access.
- No TODO or placeholder comments: the code is complete and works as written.
- Every view that loads data handles three states: loading (a short "Loading…" message), empty (a friendly "No contacts found" style message) and error (the error's message, with a "Try again" button).
- Lists load one page first and offer a "Load more" button that fetches the next page with `nextCursor`, appends the items, and disappears when `nextCursor` is null. Don't load every page up front.
- Search inputs wait for the user (a Search button, Enter, or a short debounce) instead of calling the API on every keystroke.
