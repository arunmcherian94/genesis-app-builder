import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import PromptBox from './PromptBox.vue'

function mountBox(props: Partial<{ running: boolean; dirty: boolean }> = {}) {
  return mount(PromptBox, {
    props: { running: false, dirty: false, empty: false, modelValue: 'show my contacts', ...props },
  })
}

describe('PromptBox keys', () => {
  it('Enter sends the trimmed prompt', async () => {
    const w = mountBox()
    await w.find('textarea').trigger('keydown', { key: 'Enter' })
    expect(w.emitted('send')).toEqual([['show my contacts']])
  })

  it('Shift+Enter does not send (it adds a new line)', async () => {
    const w = mountBox()
    await w.find('textarea').trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(w.emitted('send')).toBeUndefined()
  })

  it('Enter while an input method is composing does not send', async () => {
    const w = mountBox()
    await w.find('textarea').trigger('keydown', { key: 'Enter', isComposing: true })
    expect(w.emitted('send')).toBeUndefined()
  })

  it('Enter does not send while unsaved edits block sending', async () => {
    const w = mountBox({ dirty: true })
    await w.find('textarea').trigger('keydown', { key: 'Enter' })
    expect(w.emitted('send')).toBeUndefined()
  })
})
