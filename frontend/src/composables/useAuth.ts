import { shallowReadonly, shallowRef } from 'vue'
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth'
import { auth } from '@/lib/firebase'

const GENERIC_MESSAGE = 'Something went wrong, please try again'

const MESSAGES: Record<string, string> = {
  'auth/invalid-credential': 'Email or password is incorrect',
  'auth/wrong-password': 'Email or password is incorrect',
  'auth/user-not-found': 'Email or password is incorrect',
  'auth/email-already-in-use': 'Email already in use',
  'auth/weak-password': 'Password too weak',
  'auth/too-many-requests': 'Too many attempts, try again later',
  'auth/invalid-email': 'Enter a valid email',
  'auth/network-request-failed': 'Network problem, check your connection and try again',
}

/** Maps a Firebase error to a message safe to show. Raw Firebase text is never shown. */
export function friendlyAuthError(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code
  return (typeof code === 'string' && MESSAGES[code]) || GENERIC_MESSAGE
}

// Module-level state: one Firebase listener for the whole app, shared by every caller.
const user = shallowRef<User | null>(null)
let resolveReady: () => void = () => {}
/** Resolves once Firebase has restored (or found no) session: the first listener callback. */
export const authReady: Promise<void> = new Promise((resolve) => {
  resolveReady = resolve
})

onAuthStateChanged(
  auth,
  (u) => {
    user.value = u
    resolveReady()
  },
  () => {
    // Listener failed: treat as signed out so the guard sends the visitor to /login, not a hang.
    user.value = null
    resolveReady()
  },
)

export function useAuth() {
  // Errors are rethrown as Errors with a friendly message; callers just display `e.message`.
  async function run(action: () => Promise<unknown>): Promise<void> {
    try {
      await action()
    } catch (e) {
      throw new Error(friendlyAuthError(e))
    }
  }

  return {
    // shallowReadonly: `user.value` stays Firebase's raw User (a deep readonly proxy would break
    // methods like getIdToken()).
    user: shallowReadonly(user),
    authReady,
    signIn: (email: string, password: string) =>
      run(() => signInWithEmailAndPassword(auth, email, password)),
    signUp: (email: string, password: string) =>
      run(() => createUserWithEmailAndPassword(auth, email, password)),
    signOut: () => run(() => firebaseSignOut(auth)),
  }
}
