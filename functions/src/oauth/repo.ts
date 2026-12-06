// Firestore access for the OAuth flow. The only module here that touches
// Firestore, so service.ts can be tested with an in-memory repo.
//
// Documents (S3 spec, Data shapes), all server-only except users/{uid}/locations:
//   oauthStates/{sha256(state)}       uid, expiresAt, usedAt (never the raw state)
//   hlConnections/{uid}_{locationId}  tokens and refresh lock
//   users/{uid}/locations/{locationId} what the browser lists
import { Timestamp, type Firestore } from "firebase-admin/firestore";

export interface ConnectionInput {
  uid: string;
  locationId: string;
  companyId: string | null;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry, epoch ms. */
  expiresAtMs: number;
  scopes: string[];
  locationName: string | null;
}

export type SaveResult = "saved" | "limit_reached";

export interface OAuthRepo {
  /** Records a single-use state (by its hash) for `uid`, valid until `expiresAtMs`. */
  createState(stateHash: string, uid: string, expiresAtMs: number): Promise<void>;
  /**
   * Marks the state used and returns its uid. Null (and nothing changed) when
   * it is missing, already used or expired.
   */
  consumeState(stateHash: string, nowMs: number): Promise<string | null>;
  /**
   * Writes the connection and the browser-visible location together. A new
   * location when the user already has `maxConnections` is refused, with
   * nothing written. Reconnecting keeps the original connectedAt.
   */
  saveConnection(input: ConnectionInput, maxConnections: number, nowMs: number): Promise<SaveResult>;
}

/** Schema version of users/{uid}/locations documents (browser-read, additive changes only). */
export const LOCATION_SCHEMA_VERSION = 1;

export function connectionId(uid: string, locationId: string): string {
  return `${uid}_${locationId}`;
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreOAuthRepo(db: () => Firestore): OAuthRepo {
  return {
    async createState(stateHash, uid, expiresAtMs) {
      // create(), not set(): a collision fails instead of overwriting.
      await db()
        .collection("oauthStates")
        .doc(stateHash)
        .create({ uid, expiresAt: Timestamp.fromMillis(expiresAtMs), usedAt: null });
    },

    async consumeState(stateHash, nowMs) {
      const ref = db().collection("oauthStates").doc(stateHash);
      // In a transaction so two callbacks racing on one state cannot both win.
      return db().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.data();
        if (data === undefined) return null;
        const { uid, expiresAt } = data as { uid?: unknown; expiresAt?: unknown };
        const valid =
          typeof uid === "string" &&
          uid !== "" &&
          data.usedAt === null &&
          expiresAt instanceof Timestamp &&
          expiresAt.toMillis() > nowMs;
        if (!valid) return null;
        tx.update(ref, { usedAt: Timestamp.fromMillis(nowMs) });
        return uid;
      });
    },

    async saveConnection(input, maxConnections, nowMs) {
      const { uid, locationId } = input;
      const locations = db().collection("users").doc(uid).collection("locations");
      const locationRef = locations.doc(locationId);
      const connectionRef = db().collection("hlConnections").doc(connectionId(uid, locationId));

      return db().runTransaction(async (tx) => {
        // All reads before any write (a Firestore transaction rule). The
        // user's locations are at most maxConnections small documents;
        // select() fetches no fields, only the IDs.
        const [existing, connection] = await Promise.all([
          tx.get(locations.select()),
          tx.get(connectionRef),
        ]);
        const isNew = !existing.docs.some((d) => d.id === locationId);
        if (isNew && existing.size >= maxConnections) return "limit_reached";

        const now = Timestamp.fromMillis(nowMs);
        const previous: unknown = connection.get("connectedAt");
        const connectedAt = previous instanceof Timestamp ? previous : now;

        tx.set(connectionRef, {
          uid,
          locationId,
          companyId: input.companyId,
          accessToken: input.accessToken,
          refreshToken: input.refreshToken,
          expiresAt: Timestamp.fromMillis(input.expiresAtMs),
          scopes: input.scopes,
          status: "connected",
          connectedAt,
          updatedAt: now,
          // A reconnect replaces the tokens, so any refresh in flight is moot.
          refreshLockUntil: null,
          refreshLockId: null,
        });
        tx.set(locationRef, {
          locationName: input.locationName,
          status: "connected",
          connectedAt,
          updatedAt: now,
          schemaVersion: LOCATION_SCHEMA_VERSION,
        });
        return "saved";
      });
    },
  };
}
