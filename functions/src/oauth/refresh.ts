// HighLevel access tokens per connection, refreshed at most once at a time
// (S3 AC4, P7; D22 single-flight per connection).
//
// Why single-flight: HighLevel refresh tokens are single-use. Each refresh
// returns a new refresh token and invalidates the old one, so two concurrent
// refreshes with the same token would break the connection. A lock in the
// connection document, claimed in a Firestore transaction, lets exactly one
// caller refresh; the others wait and pick up the new token.
//
// Flow of getAccess(uid, locationId, requestId) (getAccessToken is the same,
// without the scopes):
//   1. Read hlConnections/{uid}_{locationId} (plain read; a transaction only
//      when the lock looks claimable, re-checking everything inside it).
//      - missing → not_connected; status needs_reconnect → reconnect_required
//      - token valid (expiresAt − skew > now) → return it, no write
//      - lock free or stale (refreshLockUntil null or ≤ now) → claim it
//      - lock held by someone else → wait (backoff), go to 1; give up → busy
//   2. Holder calls HighLevel OUTSIDE the transaction (never retried: a
//      refresh is a write on HighLevel's side and the token is single-use).
//   3. Transaction: write the outcome, but only if the stored refresh token is
//      still the one we spent (see "Compare-on-refresh-token" below).
//
// Compare-on-refresh-token: every write after the HighLevel call is guarded by
// "the stored refreshToken still equals the one this caller spent", not only
// by the lock id. The lock id answers "is the lock still mine?"; the refresh
// token answers "is my result still the latest?", which is what matters:
//   - Success, lock still ours → write tokens, clear lock (normal case).
//   - Success, lock expired and taken by someone else, refresh token unchanged
//     → we hold the ONLY valid refresh token now (ours rotated the old one),
//     so we still write it; dropping it would strand the connection. The other
//     holder's lock is left alone; its refresh with the spent token fails with
//     invalid_grant, and its guard (below) sees the token changed and returns
//     our new access token instead of marking the connection broken.
//   - Success, refresh token changed (the user reconnected meanwhile, or
//     another holder wrote) → keep the stored tokens, return our access token
//     (still valid for its lifetime).
//   - invalid_grant, refresh token unchanged → mark both documents
//     needs_reconnect. If it changed, someone else rotated it: loop and read.
//   - invalid_client (our client ID/secret rejected) → release the lock, keep
//     status connected, log an error, throw misconfigured.
//   - Transient error → release the lock if ours, keep status, throw upstream.
import { randomUUID } from "node:crypto";

import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";

import type { TokenSet } from "../highlevel/oauthClient.js";
import { log, type Logger } from "../lib/logger.js";
import { connectionId } from "./repo.js";

export type { TokenSet };

/**
 * Calls HighLevel's token endpoint with a refresh token. A rejection whose
 * `kind` is "invalid_grant" is permanent (refresh token dead);
 * "invalid_client" means our client credentials are wrong (configuration,
 * the refresh token is untouched); anything else is treated as transient.
 */
export type RefreshFn = (refreshToken: string) => Promise<TokenSet>;

export type TokenErrorKind =
  /** No connection for this user and sub-account. */
  | "not_connected"
  /** The connection's refresh failed permanently; the user must connect again. */
  | "reconnect_required"
  /** Another caller held the refresh lock for the whole wait. */
  | "busy"
  /** HighLevel rejected our client ID/secret: a configuration error, not the user's. */
  | "misconfigured"
  /** HighLevel's token endpoint failed (network, 5xx, ...). */
  | "upstream";

export class TokenError extends Error {
  constructor(
    readonly kind: TokenErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "TokenError";
  }
}

export interface TokenProviderOptions {
  db: Firestore;
  refresh: RefreshFn;
  /** Refresh this many seconds before expiry (config.highLevel.tokenRefreshSkewSeconds). */
  skewSeconds: number;
  /** Lock lifetime; also how long a waiter waits (config.highLevel.refreshLockSeconds). */
  lockSeconds: number;
  /** Clock in epoch ms (tests inject a fake one). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
  /** First wait between re-reads while another caller holds the lock. */
  waitInitialMs?: number;
  /** Wait cap; the wait doubles from waitInitialMs up to this. */
  waitMaxMs?: number;
  /** Random source in [0, 1) for wait jitter (tests pin it). */
  random?: () => number;
}

/** An access token and the scopes the connection holds (the gateway's scope check). */
export interface AccessGrant {
  accessToken: string;
  scopes: string[];
}

export interface TokenProvider {
  /** `requestId` goes on every log line this call writes. */
  getAccessToken(uid: string, locationId: string, requestId: string): Promise<string>;
  /**
   * Same as getAccessToken, plus the connection's scopes: from the stored
   * document, or from HighLevel's response when this call refreshed.
   */
  getAccess(uid: string, locationId: string, requestId: string): Promise<AccessGrant>;
}

const DEFAULT_WAIT_INITIAL_MS = 100;
const DEFAULT_WAIT_MAX_MS = 1000;

/** The fields of hlConnections/{uid}_{locationId} this module reads. */
interface ConnectionDoc {
  accessToken: string;
  refreshToken: string;
  expiresAt: Timestamp;
  status: "connected" | "needs_reconnect";
  refreshLockUntil: Timestamp | null;
  refreshLockId: string | null;
  /** Written at connect and on every refresh; read defensively (older documents). */
  scopes?: unknown;
}

type ClaimResult =
  | { type: "token"; grant: AccessGrant }
  | { type: "claimed"; lockId: string; refreshToken: string }
  | { type: "wait" };

function errorKind(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "kind" in err) {
    const kind = (err as { kind: unknown }).kind;
    return typeof kind === "string" ? kind : undefined;
  }
  return undefined;
}

/** The stored scopes, keeping only strings; none when the field is missing or malformed. */
function scopesOf(c: ConnectionDoc): string[] {
  return Array.isArray(c.scopes) ? c.scopes.filter((s): s is string => typeof s === "string") : [];
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createTokenProvider(opts: TokenProviderOptions): TokenProvider {
  const { db, refresh, skewSeconds, lockSeconds } = opts;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const logger = opts.logger ?? log;
  const waitInitialMs = opts.waitInitialMs ?? DEFAULT_WAIT_INITIAL_MS;
  const waitMaxMs = opts.waitMaxMs ?? DEFAULT_WAIT_MAX_MS;
  const random = opts.random ?? Math.random;

  const isValid = (c: ConnectionDoc): boolean => c.expiresAt.toMillis() - skewSeconds * 1000 > now();

  const lockFree = (c: ConnectionDoc): boolean =>
    c.refreshLockUntil === null || c.refreshLockUntil === undefined || c.refreshLockUntil.toMillis() <= now();

  /** Throws for a missing or needs_reconnect connection; otherwise returns its data. */
  function checkConnection(snap: DocumentSnapshot): ConnectionDoc {
    if (!snap.exists) throw new TokenError("not_connected", "No HighLevel connection for this sub-account");
    const c = snap.data() as ConnectionDoc;
    if (c.status === "needs_reconnect") {
      throw new TokenError("reconnect_required", "The sub-account must be connected again");
    }
    return c;
  }

  async function claim(uid: string, locationId: string): Promise<ClaimResult> {
    const ref = db.collection("hlConnections").doc(connectionId(uid, locationId));

    // Plain read first: the common case (valid token) and waiting (lock held)
    // need no transaction, which keeps waiters from contending with the
    // holder's write. Only a possible claim runs a transaction (and re-checks).
    const pre = checkConnection(await ref.get());
    if (isValid(pre)) return { type: "token", grant: { accessToken: pre.accessToken, scopes: scopesOf(pre) } };
    if (!lockFree(pre)) return { type: "wait" };

    return db.runTransaction(async (tx) => {
      const c = checkConnection(await tx.get(ref));
      if (isValid(c)) return { type: "token", grant: { accessToken: c.accessToken, scopes: scopesOf(c) } };
      if (!lockFree(c)) return { type: "wait" };

      // The closure may re-run on contention; the last run's id is the one committed.
      const lockId = randomUUID();
      tx.update(ref, {
        refreshLockUntil: Timestamp.fromMillis(now() + lockSeconds * 1000),
        refreshLockId: lockId,
      });
      return { type: "claimed", lockId, refreshToken: c.refreshToken };
    });
  }

  /**
   * Writes a successful refresh. Returns the scopes now stored, or null if the
   * stored token moved on (not written). A refresh response without `scope`
   * (parsed as []) keeps the stored scopes instead of wiping them.
   */
  async function saveRefreshed(uid: string, locationId: string, lockId: string, spent: string, fresh: TokenSet): Promise<string[] | null> {
    const ref = db.collection("hlConnections").doc(connectionId(uid, locationId));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const c = snap.data() as ConnectionDoc;
      if (c.refreshToken !== spent) return null;
      const scopes = fresh.scopes.length > 0 ? fresh.scopes : scopesOf(c);
      tx.update(ref, {
        accessToken: fresh.accessToken,
        refreshToken: fresh.refreshToken,
        expiresAt: Timestamp.fromMillis(now() + fresh.expiresIn * 1000),
        scopes,
        updatedAt: FieldValue.serverTimestamp(),
        // Clear the lock only if it is still ours; another holder clears its own.
        ...(c.refreshLockId === lockId ? { refreshLockUntil: null, refreshLockId: null } : {}),
      });
      return scopes;
    });
  }

  /** Marks both documents needs_reconnect. Returns false if the token was rotated by someone else. */
  async function markReconnect(uid: string, locationId: string, lockId: string, spent: string): Promise<boolean> {
    const ref = db.collection("hlConnections").doc(connectionId(uid, locationId));
    const locRef = db.collection("users").doc(uid).collection("locations").doc(locationId);
    return db.runTransaction(async (tx) => {
      const [snap, locSnap] = await Promise.all([tx.get(ref), tx.get(locRef)]);
      // Deleted meanwhile: not ours to mark. The caller re-reads and gets not_connected.
      if (!snap.exists) return false;
      const c = snap.data() as ConnectionDoc;
      const ownLock = c.refreshLockId === lockId ? { refreshLockUntil: null, refreshLockId: null } : {};
      if (c.refreshToken !== spent) {
        if (Object.keys(ownLock).length > 0) tx.update(ref, ownLock);
        return false;
      }
      tx.update(ref, { status: "needs_reconnect", updatedAt: FieldValue.serverTimestamp(), ...ownLock });
      if (locSnap.exists) {
        tx.update(locRef, { status: "needs_reconnect", updatedAt: FieldValue.serverTimestamp() });
      }
      return true;
    });
  }

  async function releaseLock(uid: string, locationId: string, lockId: string): Promise<void> {
    const ref = db.collection("hlConnections").doc(connectionId(uid, locationId));
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists && (snap.data() as ConnectionDoc).refreshLockId === lockId) {
        tx.update(ref, { refreshLockUntil: null, refreshLockId: null });
      }
    });
  }

  /** Refreshes as the lock holder. Returns the new grant, or null to re-read (rotated elsewhere). */
  async function refreshAsHolder(
    requestId: string,
    uid: string,
    locationId: string,
    lockId: string,
    spent: string,
  ): Promise<AccessGrant | null> {
    const started = now();
    const logLine = (outcome: string, extra: Record<string, unknown> = {}): void =>
      logger.info("hl.refresh", { requestId, uid, locationId, outcome, latencyMs: now() - started, ...extra });

    let fresh: TokenSet;
    try {
      fresh = await refresh(spent);
    } catch (err) {
      const kind = errorKind(err);
      if (kind === "invalid_grant") {
        const marked = await markReconnect(uid, locationId, lockId, spent);
        if (!marked) {
          logLine("invalid_grant_superseded");
          return null;
        }
        logLine("invalid_grant");
        throw new TokenError("reconnect_required", "HighLevel rejected the refresh token");
      }
      await releaseLock(uid, locationId, lockId);
      if (kind === "invalid_client") {
        // Our credentials, not the user's grant: keep the connection
        // `connected` (marking it broken would make every user reconnect
        // for an operator mistake) and log it as an error.
        logger.error("hl.refresh", { requestId, uid, locationId, outcome: "client_rejected", latencyMs: now() - started });
        throw new TokenError("misconfigured", "HighLevel rejected the app's client credentials");
      }
      // Only the error kind is logged: upstream messages are not trusted to be token-free.
      logLine("upstream_error", { errorKind: kind ?? "unknown" });
      throw new TokenError("upstream", "HighLevel token refresh failed");
    }

    const savedScopes = await saveRefreshed(uid, locationId, lockId, spent, fresh);
    logLine(savedScopes ? "refreshed" : "refreshed_superseded");
    return { accessToken: fresh.accessToken, scopes: savedScopes ?? fresh.scopes };
  }

  async function getAccess(uid: string, locationId: string, requestId: string): Promise<AccessGrant> {
    const deadline = now() + lockSeconds * 1000;
    let wait = waitInitialMs;
    for (;;) {
      const result = await claim(uid, locationId);
      if (result.type === "token") return result.grant;
      if (result.type === "claimed") {
        const grant = await refreshAsHolder(requestId, uid, locationId, result.lockId, result.refreshToken);
        if (grant !== null) return grant;
        continue;
      }
      if (now() >= deadline) {
        logger.warn("hl.refresh", { requestId, uid, locationId, outcome: "busy" });
        throw new TokenError("busy", "Another request is refreshing this connection");
      }
      // Equal jitter (half fixed, half random): waiters on one connection
      // spread out instead of re-reading in lockstep.
      await sleep(wait / 2 + random() * (wait / 2));
      wait = Math.min(wait * 2, waitMaxMs);
    }
  }

  return {
    getAccess,
    getAccessToken: async (uid, locationId, requestId) => (await getAccess(uid, locationId, requestId)).accessToken,
  };
}
