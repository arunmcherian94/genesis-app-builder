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
