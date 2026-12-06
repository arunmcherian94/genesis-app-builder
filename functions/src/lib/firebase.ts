// firebase-admin, initialised once per instance and only when first used.
// In the Functions emulator, FIREBASE_AUTH_EMULATOR_HOST is set automatically,
// so verifyIdToken checks emulator tokens there.
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

import type { VerifiedUser } from "../middleware/auth.js";

function adminApp(): void {
  // Credentials and project come from the runtime (no config needed).
  if (getApps().length === 0) initializeApp();
}

/**
 * The Firestore client, created on first call (not at import, so loading the
 * module for deploy analysis or tests touches nothing). In the emulator,
 * FIRESTORE_EMULATOR_HOST points it at the local Firestore.
 */
export function firestore(): Firestore {
  adminApp();
  return getFirestore();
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
