import { getApp, getApps, initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth } from 'firebase/auth'
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore'
import { authEmulatorUrl, firebaseConfig, firestoreEmulator } from '@/config'

// Reuse the app if this module runs again (dev hot reload); a second initializeApp throws.
const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig)

// getAuth uses local persistence (IndexedDB) by default: the session survives a page
// refresh and browser restart, which is what keeps users signed in.
export const auth = getAuth(app)

if (authEmulatorUrl) {
  connectAuthEmulator(auth, authEmulatorUrl, { disableWarnings: true })
}

// The browser only reads Firestore (live listeners); every write goes through the API.
export const db = getFirestore(app)

if (firestoreEmulator) {
  connectFirestoreEmulator(db, firestoreEmulator.host, firestoreEmulator.port)
}
