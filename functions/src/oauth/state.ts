// OAuth `state` (S3): a random single-use value, as HighLevel's OAuth guide
// asks. Start stores only its SHA-256 (oauthStates/{hash}: uid, expiry,
// usedAt) and hands the raw value to the browser twice: in the authorize URL
// and as `browserBinding` for the `__session` cookie. The callback requires
// the cookie to exactly match the returned state (login-CSRF: a link started
// by someone else cannot finish in another browser), then consumes the
// stored hash once (replay).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Bytes of randomness in a state (256 bits: unguessable). */
const STATE_BYTES = 32;

export function newState(): string {
  return randomBytes(STATE_BYTES).toString("base64url");
}

/** Document ID for a state: its SHA-256 in hex, so the raw value is never stored. */
export function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

/** True when the cookie value exactly equals the returned state; constant time. */
export function cookieMatchesState(cookie: string | undefined, state: string): boolean {
  if (!cookie) return false;
  const given = Buffer.from(cookie);
  const expected = Buffer.from(state);
  // timingSafeEqual throws on different lengths; a different length is a mismatch.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
