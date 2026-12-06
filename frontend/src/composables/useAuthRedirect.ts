import { watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAuth } from '@/composables/useAuth'

/** Sends the visitor to /login when the session ends (sign-out in another tab, expired user). */
export function useAuthRedirect(): void {
  const { user } = useAuth()
  const router = useRouter()
  watch(user, (u) => {
    if (u === null) void router.replace('/login')
  })
}
