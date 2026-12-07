// Runtime configuration. Every value has a default; override with VITE_* variables
// (set in an untracked frontend/.env.local, or in the build environment).

const DEFAULT_DEV_API_BASE_URL = 'http://127.0.0.1:5001/genesis-app-builder-989e5/asia-south1/api'
// The deployed function's own URL (not secret). The browser calls it directly, never via Hosting.
const DEFAULT_PROD_API_BASE_URL =
  'https://asia-south1-genesis-app-builder-989e5.cloudfunctions.net/api'
const DEFAULT_API_TIMEOUT_MS = 10_000
// Matches the server's OAuth state lifetime: the binding cookie is useless after the state expires.
const DEFAULT_OAUTH_BINDING_MAX_AGE_SECONDS = 600
const DEFAULT_OAUTH_AUTHORIZE_HOSTS = 'marketplace.gohighlevel.com'
const DEFAULT_DEV_AUTH_EMULATOR_URL = 'http://127.0.0.1:9099'
const DEFAULT_DEV_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080'
// Until the generation stream's response headers arrive: the gate, the run claim and a cold start.
const DEFAULT_GENERATION_CONNECT_TIMEOUT_MS = 30_000
// No bytes on the stream for this long ends it as interrupted: three missed 15 s heartbeats.
const DEFAULT_GENERATION_IDLE_TIMEOUT_MS = 45_000
// After a dropped stream, how long to wait for the run's record to show up before giving up on it.
const DEFAULT_GENERATION_RECORD_GRACE_MS = 5_000
// Chat messages (and generation records) shown in the workspace, newest first.
const DEFAULT_CHAT_HISTORY_LIMIT = 20
// The preview waits this long after the last change to the saved files (or the pass version)
// before it applies them, so one burst of listener updates becomes one sandbox update.
const DEFAULT_PREVIEW_UPDATE_DEBOUNCE_MS = 600
// The preview shows "session expired" this long before the pass's expiresAt, so the app's calls
// never fail right at the edge.
const DEFAULT_PREVIEW_PASS_EXPIRY_MARGIN_MS = 30_000
// Snapshots listed in the Snapshots sheet, newest first.
const DEFAULT_SNAPSHOT_LIST_LIMIT = 20

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return raw !== undefined && Number.isInteger(n) && n > 0 ? n : fallback
}

export const apiBaseUrl: string = (
  import.meta.env.VITE_API_BASE_URL ||
  (import.meta.env.DEV ? DEFAULT_DEV_API_BASE_URL : DEFAULT_PROD_API_BASE_URL)
).replace(/\/+$/, '')

export const apiTimeoutMs: number = positiveInt(
  import.meta.env.VITE_API_TIMEOUT_MS,
  DEFAULT_API_TIMEOUT_MS,
)

export const generationConnectTimeoutMs: number = positiveInt(
  import.meta.env.VITE_GENERATION_CONNECT_TIMEOUT_MS,
  DEFAULT_GENERATION_CONNECT_TIMEOUT_MS,
)

export const generationIdleTimeoutMs: number = positiveInt(
  import.meta.env.VITE_GENERATION_IDLE_TIMEOUT_MS,
  DEFAULT_GENERATION_IDLE_TIMEOUT_MS,
)

export const generationRecordGraceMs: number = positiveInt(
  import.meta.env.VITE_GENERATION_RECORD_GRACE_MS,
  DEFAULT_GENERATION_RECORD_GRACE_MS,
)

export const chatHistoryLimit: number = positiveInt(
  import.meta.env.VITE_CHAT_HISTORY_LIMIT,
  DEFAULT_CHAT_HISTORY_LIMIT,
)

export const previewUpdateDebounceMs: number = positiveInt(
  import.meta.env.VITE_PREVIEW_UPDATE_DEBOUNCE_MS,
  DEFAULT_PREVIEW_UPDATE_DEBOUNCE_MS,
)

export const previewPassExpiryMarginMs: number = positiveInt(
  import.meta.env.VITE_PREVIEW_PASS_EXPIRY_MARGIN_MS,
  DEFAULT_PREVIEW_PASS_EXPIRY_MARGIN_MS,
)

export const snapshotListLimit: number = positiveInt(
  import.meta.env.VITE_SNAPSHOT_LIST_LIMIT,
  DEFAULT_SNAPSHOT_LIST_LIMIT,
)

// Starter prompts offered in the prompt box while a project has no files.
export const STARTER_TEMPLATES: readonly string[] = [
  'Build a contact dashboard with search and a list of upcoming appointments',
  'Recent conversations; open a contact to see details and history',
]

// Files the server writes itself on every generation; the editor keeps them read-only.
// Keep in step with SERVER_OWNED_PATHS in functions/src/generation/validator.ts.
export const SERVER_OWNED_PATHS: readonly string[] = ['src/lib/highlevel.ts', 'app.manifest.json']

// Firebase web app config. These values are public by design (they identify the project).
export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
}

// Auth emulator: dev builds only. `off` disables it (dev against the real Firebase project).
function resolveAuthEmulatorUrl(): string | null {
  if (!import.meta.env.DEV) return null
  const raw = import.meta.env.VITE_AUTH_EMULATOR_URL
  if (raw === 'off') return null
  return raw || DEFAULT_DEV_AUTH_EMULATOR_URL
}

export const authEmulatorUrl: string | null = resolveAuthEmulatorUrl()

// Firestore emulator as `host:port`: dev builds only. `off` disables it.
/** host:port to {host, port}; a missing part, or a port that is not a number, uses the default. */
export function parseEmulatorHost(raw: string): { host: string; port: number } {
  const [defHost = '', defPort = ''] = DEFAULT_DEV_FIRESTORE_EMULATOR_HOST.split(':')
  const [host, port] = raw.split(':')
  return { host: host || defHost, port: positiveInt(port, Number(defPort)) }
}

function resolveFirestoreEmulator(): { host: string; port: number } | null {
  if (!import.meta.env.DEV) return null
  const raw = import.meta.env.VITE_FIRESTORE_EMULATOR_HOST
  if (raw === 'off') return null
  return parseEmulatorHost(raw || DEFAULT_DEV_FIRESTORE_EMULATOR_HOST)
}

export const firestoreEmulator: { host: string; port: number } | null = resolveFirestoreEmulator()

export const oauthBindingMaxAgeSeconds: number = positiveInt(
  import.meta.env.VITE_OAUTH_BINDING_MAX_AGE_SECONDS,
  DEFAULT_OAUTH_BINDING_MAX_AGE_SECONDS,
)

// Hosts the browser may be sent to when connecting HighLevel (comma-separated, exact match).
export const oauthAuthorizeHosts: string[] = (
  import.meta.env.VITE_OAUTH_AUTHORIZE_HOSTS || DEFAULT_OAUTH_AUTHORIZE_HOSTS
)
  .split(',')
  .map((h: string) => h.trim().toLowerCase())
  .filter((h: string) => h !== '')
