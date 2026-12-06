/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL of the Cloud Function (a trailing slash is stripped). */
  readonly VITE_API_BASE_URL?: string
  /** Timeout for the health request, in milliseconds. */
  readonly VITE_HEALTH_TIMEOUT_MS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
