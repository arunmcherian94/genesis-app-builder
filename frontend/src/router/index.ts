import { createRouter, createWebHistory } from 'vue-router'
import HomeView from '@/views/HomeView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'home', component: HomeView },
    // Spikes (S1 only, removed before merge)
    { path: '/spikes', name: 'spikes', component: () => import('@/views/SpikesView.vue') },
  ],
})

export default router
