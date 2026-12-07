import { describe, expect, it } from 'vitest'
import { languageFor } from './editorLanguage'

describe('languageFor', () => {
  it.each([
    ['src/lib/highlevel.ts', 'typescript'],
    ['src/App.vue', 'html'],
    ['app.manifest.json', 'json'],
    ['src/style.css', 'css'],
    ['README.md', 'markdown'],
    ['notes.txt', 'plaintext'],
    ['Makefile', 'plaintext'],
    ['src/App.VUE', 'html'],
    ['src.d/noext', 'plaintext'],
  ])('%s -> %s', (path, lang) => {
    expect(languageFor(path)).toBe(lang)
  })
})
