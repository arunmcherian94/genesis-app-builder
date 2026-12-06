import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth } from 'firebase/auth'
import { authEmulatorUrl, firebaseConfig } from '@/config'

const app = initializeApp(firebaseConfig)

// getAuth uses local persistence (IndexedDB) by default: the session survives a page
// refresh and browser restart, which is what keeps users signed in.
export const auth = getAuth(app)

if (authEmulatorUrl) {
  connectAuthEmulator(auth, authEmulatorUrl, { disableWarnings: true })
}
