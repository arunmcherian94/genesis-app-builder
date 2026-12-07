import { onScopeDispose, watch, type Ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'

const MESSAGE = 'You have unsaved changes. Leave anyway?'

/**
 * Warns before losing unsaved edits: the browser's own prompt on reload/close, and a confirm
 * on in-app navigation. Both only while `isDirty` is true. `confirm` is injectable for tests.
 */
export function useUnsavedGuard(
  isDirty: Ref<boolean>,
  confirmLeave: (message: string) => boolean = (m) => window.confirm(m),
) {
  function onBeforeUnload(e: BeforeUnloadEvent) {
    e.preventDefault()
    e.returnValue = '' // legacy browsers need this to show the prompt
  }

  let attached = false
  function detach() {
    if (attached) window.removeEventListener('beforeunload', onBeforeUnload)
    attached = false
  }

  watch(
    isDirty,
    (dirty) => {
      if (dirty && !attached) {
        window.addEventListener('beforeunload', onBeforeUnload)
        attached = true
      } else if (!dirty) detach()
    },
    { immediate: true },
  )

  onBeforeRouteLeave(() => (isDirty.value ? confirmLeave(MESSAGE) : true))

  onScopeDispose(detach)
}
