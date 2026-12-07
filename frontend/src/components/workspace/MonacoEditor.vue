<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import { languageFor } from '@/lib/editorLanguage'
import { monaco } from '@/lib/monaco'

const props = defineProps<{
  path: string
  value: string
  readOnly: boolean
  /** True while the file is being streamed: keep the end of the text in view. */
  following: boolean
}>()
const emit = defineEmits<{ change: [text: string]; save: [] }>()

const host = useTemplateRef<HTMLDivElement>('host')
const editor = shallowRef<monaco.editor.IStandaloneCodeEditor | null>(null)
// One model per path, so each file keeps its own undo history.
const models = new Map<string, monaco.editor.ITextModel>()

function modelFor(path: string): monaco.editor.ITextModel {
  let model = models.get(path)
  if (!model) {
    model = monaco.editor.createModel(props.value, languageFor(path), monaco.Uri.file(path))
    models.set(path, model)
  }
  return model
}

function revealEnd() {
  const ed = editor.value
  const model = ed?.getModel()
  if (ed && model) ed.revealLine(model.getLineCount())
}

onMounted(() => {
  if (!host.value) return
  const ed = monaco.editor.create(host.value, {
    model: modelFor(props.path),
    readOnly: props.readOnly,
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    fontSize: 13,
    tabSize: 2,
  })
  editor.value = ed
  ed.onDidChangeModelContent(() => {
    // Only the user's own edits: programmatic updates already match the incoming value.
    const text = ed.getValue()
    if (text !== props.value) emit('change', text)
  })
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => emit('save'))
})

watch(
  () => props.path,
  (path) => {
    const ed = editor.value
    if (!ed) return
    const model = modelFor(path)
    // The model of a file we just opened may hold stale text; the incoming value is the truth.
    if (model.getValue() !== props.value) model.setValue(props.value)
    ed.setModel(model)
  },
)

watch(
  () => props.value,
  (value) => {
    const model = editor.value?.getModel()
    // Only touch the model when the text differs, so the cursor does not jump while typing.
    if (model && model.getValue() !== value) {
      model.setValue(value)
    }
    if (props.following) revealEnd()
  },
)

watch(
  () => props.readOnly,
  (readOnly) => editor.value?.updateOptions({ readOnly }),
)

onBeforeUnmount(() => {
  editor.value?.dispose()
  editor.value = null
  models.forEach((m) => m.dispose())
  models.clear()
})
</script>

<template>
  <div ref="host" class="h-full w-full" />
</template>
