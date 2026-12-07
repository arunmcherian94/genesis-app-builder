import { createRouter, createWebHistory } from 'vue-router'
import { authReady } from '@/composables/useAuth'
import { auth } from '@/lib/firebase'
import { createAuthGuard } from './guard'

declare module 'vue-router' {
  interface RouteMeta {
    requiresAuth?: boolean
    guestOnly?: boolean
  }
}

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', redirect: '/dashboard' },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { guestOnly: true },
    },
    {
      path: '/dashboard',
      name: 'dashboard',
      component: () => import('@/views/DashboardView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/projects/:projectId',
      name: 'workspace',
      component: () => import('@/views/WorkspaceView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue'),
    },
  ],
})

// Firebase sets auth.currentUser before a sign-in promise resolves; our reactive `user` is only
// set later in the listener callback, so reading it here could bounce a fresh sign-in to /login.
router.beforeEach(createAuthGuard({ authReady, isSignedIn: () => auth.currentUser !== null }))

export default router
