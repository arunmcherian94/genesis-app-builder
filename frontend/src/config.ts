// Runtime configuration. Every value has a default; override with VITE_* variables
// (set in an untracked frontend/.env.local, or in the build environment).

const DEFAULT_DEV_API_BASE_URL = 'http://127.0.0.1:5001/genesis-app-builder-989e5/asia-south1/api'
// The deployed function's own URL (not secret). The browser calls it directly, never via Hosting.
const DEFAULT_PROD_API_BASE_URL =
  'https://asia-south1-genesis-app-builder-989e5.cloudfunctions.net/api'
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return raw !== undefined && Number.isInteger(n) && n > 0 ? n : fallback
}

export const apiBaseUrl: string = (
  import.meta.env.VITE_API_BASE_URL ||
  (import.meta.env.DEV ? DEFAULT_DEV_API_BASE_URL : DEFAULT_PROD_API_BASE_URL)
).replace(/\/+$/, '')

export const healthTimeoutMs: number = positiveInt(
  import.meta.env.VITE_HEALTH_TIMEOUT_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
)
