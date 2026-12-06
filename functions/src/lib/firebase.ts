// firebase-admin, initialised once per instance and only when first used.
// In the Functions emulator, FIREBASE_AUTH_EMULATOR_HOST is set automatically,
// so verifyIdToken checks emulator tokens there.
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

import type { VerifiedUser } from "../middleware/auth.js";

function adminApp(): void {
  // Credentials and project come from the runtime (no config needed).
  if (getApps().length === 0) initializeApp();
}

/**
 * Verifies a Firebase ID token locally against Google's cached public keys
 * (no network call per request once cached). No revocation check: that costs
 * a call per request, and ID tokens expire after an hour anyway (S2 spec).
 */
export async function verifyFirebaseIdToken(token: string): Promise<VerifiedUser> {
  adminApp();
  const decoded = await getAuth().verifyIdToken(token);
  return decoded.email !== undefined ? { uid: decoded.uid, email: decoded.email } : { uid: decoded.uid };
}
