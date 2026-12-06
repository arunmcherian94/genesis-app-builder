/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL of the Cloud Function (a trailing slash is stripped). */
  readonly VITE_API_BASE_URL?: string
  /** Timeout for every API request, in milliseconds. */
  readonly VITE_API_TIMEOUT_MS?: string
  /** Firebase web app config (public by design). */
  readonly VITE_FIREBASE_API_KEY?: string
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string
  readonly VITE_FIREBASE_PROJECT_ID?: string
  readonly VITE_FIREBASE_APP_ID?: string
  readonly VITE_FIREBASE_STORAGE_BUCKET?: string
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string
  /** Auth emulator URL in dev (default http://127.0.0.1:9099); `off` disables it. */
  readonly VITE_AUTH_EMULATOR_URL?: string
  /** Firestore emulator as host:port in dev (default 127.0.0.1:8080); `off` disables it. */
  readonly VITE_FIRESTORE_EMULATOR_HOST?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
