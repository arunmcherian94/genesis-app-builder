// Firestore reads for the gateway that no other repo offers: the caller's
// sub-account document, checked before a preview pass is issued. Projects
// come from projects/repo.ts and connection tokens from oauth/refresh.ts.
import type { Firestore } from "firebase-admin/firestore";

/** users/{uid}/locations/{locationId}, as written by the OAuth flow (S3). */
export interface LocationRecord {
  /** `connected` or `needs_reconnect` (anything else is treated as not connected). */
  status: string;
  /** HighLevel's name for the sub-account, when the lookup at connect found one. */
  name: string | null;
}

export interface GatewayRepo {
  /** The caller's sub-account, or null when they never connected it. */
  getLocation(uid: string, locationId: string): Promise<LocationRecord | null>;
}

/** `db` is a getter so firebase-admin initialises on first use, not at import. */
export function firestoreGatewayRepo(db: () => Firestore): GatewayRepo {
  return {
    async getLocation(uid, locationId) {
      const snap = await db().collection("users").doc(uid).collection("locations").doc(locationId).get();
      const data = snap.data();
      if (data === undefined) return null;
      const name: unknown = data.locationName;
      return {
        status: typeof data.status === "string" ? data.status : "",
        name: typeof name === "string" && name.trim() !== "" ? name : null,
      };
    },
  };
}
