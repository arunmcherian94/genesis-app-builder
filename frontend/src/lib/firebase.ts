import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth } from 'firebase/auth'
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore'
import { authEmulatorUrl, firebaseConfig, firestoreEmulatorHost } from '@/config'

const app = initializeApp(firebaseConfig)

// getAuth uses local persistence (IndexedDB) by default: the session survives a page
// refresh and browser restart, which is what keeps users signed in.
export const auth = getAuth(app)

if (authEmulatorUrl) {
  connectAuthEmulator(auth, authEmulatorUrl, { disableWarnings: true })
}

// The browser only reads Firestore (live listeners); every write goes through the API.
export const db = getFirestore(app)

if (firestoreEmulatorHost) {
  const [host = '127.0.0.1', port = '8080'] = firestoreEmulatorHost.split(':')
  connectFirestoreEmulator(db, host, Number(port))
}
