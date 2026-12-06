// Signed OAuth `state` (S3 P2): base64url(JSON payload) "." base64url(HMAC-SHA256).
// The signature proves we issued it and binds it to a uid and expiry; the
// one-time nonce (consumed in Firestore by the callback) stops replays, which
// a signature alone cannot.
//
// Browser binding (S3 P11, login-CSRF): start also returns a random value the
// web app keeps in the `__session` cookie; the state carries only its SHA-256
// (`bh`), and the callback requires the cookie to hash to it. So a connect
// link started by someone else cannot finish in another person's browser.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface StatePayload {
  uid: string;
  nonce: string;
  /** Expiry, epoch seconds (JWT convention). */
  exp: number;
  /** SHA-256 (base64url) of the browser binding; the raw value is never stored. */
  bh: string;
}

export type StateFailure = "bad_format" | "bad_signature" | "expired";

export type VerifyResult = { ok: true; payload: StatePayload } | { ok: false; reason: StateFailure };

/** Bytes of randomness in a nonce (256 bits: unguessable). */
const NONCE_BYTES = 32;

export function newNonce(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

/** A fresh browser binding, as strong as a nonce. */
export function newBrowserBinding(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

export function hashBinding(binding: string): string {
  return createHash("sha256").update(binding).digest("base64url");
}

/** True when `binding` (from the cookie) hashes to `expectedHash` (from the state); constant time. */
export function bindingMatches(binding: string | undefined, expectedHash: string): boolean {
  if (!binding) return false;
  const given = Buffer.from(hashBinding(binding), "base64url");
  const expected = Buffer.from(expectedHash, "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function sign(data: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

export function signState(payload: StatePayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body, secret).toString("base64url")}`;
}

function isPayload(value: unknown): value is StatePayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.uid === "string" &&
    v.uid !== "" &&
    typeof v.nonce === "string" &&
    v.nonce !== "" &&
    typeof v.exp === "number" &&
    Number.isFinite(v.exp) &&
    typeof v.bh === "string" &&
    v.bh !== ""
  );
}

/**
 * Checks the signature first (constant time) and only then parses the
 * payload, so nothing an attacker wrote is interpreted unless we signed it.
 */
export function verifyState(token: string, secret: string, nowMs: number): VerifyResult {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "bad_format" };
  const [body, sig] = parts as [string, string];

  const expected = sign(body, secret);
  const given = Buffer.from(sig, "base64url");
  // timingSafeEqual throws on different lengths; a wrong length is a bad signature.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_signature" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad_format" };
  }
  if (!isPayload(payload)) return { ok: false, reason: "bad_format" };
  if (payload.exp * 1000 <= nowMs) return { ok: false, reason: "expired" };
  return { ok: true, payload: { uid: payload.uid, nonce: payload.nonce, exp: payload.exp, bh: payload.bh } };
}
