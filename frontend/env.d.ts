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
  /** Lifetime of the OAuth browser-binding cookie in seconds (default 600). */
  readonly VITE_OAUTH_BINDING_MAX_AGE_SECONDS?: string
  /** Comma-separated hosts allowed for the HighLevel authorize URL (default marketplace.gohighlevel.com). */
  readonly VITE_OAUTH_AUTHORIZE_HOSTS?: string
  /** Generation stream: time to wait for the response headers, in milliseconds (default 30000). */
  readonly VITE_GENERATION_CONNECT_TIMEOUT_MS?: string
  /** Generation stream: no bytes for this long ends it as interrupted, in milliseconds (default 45000). */
  readonly VITE_GENERATION_IDLE_TIMEOUT_MS?: string
  /** After a dropped generation stream, wait this long for the run record, in milliseconds (default 5000). */
  readonly VITE_GENERATION_RECORD_GRACE_MS?: string
  /** Chat messages and run records shown in the workspace (default 20). */
  readonly VITE_CHAT_HISTORY_LIMIT?: string
  /** Preview: wait this long after the last file change before updating the sandbox, in milliseconds (default 600). */
  readonly VITE_PREVIEW_UPDATE_DEBOUNCE_MS?: string
  /** Preview: show "session expired" this long before the pass expires, in milliseconds (default 30000). */
  readonly VITE_PREVIEW_PASS_EXPIRY_MARGIN_MS?: string
  /** Snapshots listed in the Snapshots sheet (default 20). */
  readonly VITE_SNAPSHOT_LIST_LIMIT?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
