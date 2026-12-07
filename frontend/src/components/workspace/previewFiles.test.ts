import { describe, expect, it } from 'vitest'
import { buildPreviewSetup, RUNTIME_FILE } from './previewFiles'

const pass = {
  pass: 'pass.token"with-quote',
  expiresAt: '2026-12-08T12:00:00.000Z',
  locationId: 'L1',
  functions: ['contacts.search'],
}
const API = 'https://api.example.test'

const files = [
  { path: 'src/main.ts', content: 'import App from "./App.vue"' },
  { path: 'src/App.vue', content: '<template>Hi</template>' },
  { path: 'app.manifest.json', content: '{"functions":[]}' },
]

describe('buildPreviewSetup', () => {
  it('adds the host files', () => {
    const setup = buildPreviewSetup(files, pass, API)
    expect(setup.entry).toBe('/src/main.ts')
    expect(setup.template).toBe('vue-cli')
    // Every project file, keyed by "/" + its path.
    expect(setup.files['/src/main.ts']!.code).toBe(files[0]!.content)
    expect(setup.files['/src/App.vue']!.code).toBe(files[1]!.content)
    expect(setup.files['/app.manifest.json']!.code).toBe(files[2]!.content)
    // The host's own files.
    const pkg = JSON.parse(setup.files['/package.json']!.code)
    expect(pkg).toEqual({
      main: '/src/main.ts',
      dependencies: { vue: '^3.2.8' },
      devDependencies: { '@vue/cli-plugin-babel': '4.5.0', typescript: '^4.9.5' },
    })
    expect(setup.files['/public/index.html']!.code).toContain('<div id="app"></div>')
    expect(setup.files['/src/shims-vue.d.ts']!.code).toContain("declare module '*.vue'")
    expect(Object.keys(setup.files).sort()).toEqual(
      [
        '/app.manifest.json',
        '/package.json',
        '/public/index.html',
        '/src/App.vue',
        '/src/lib/genesisRuntime.ts',
        '/src/main.ts',
        '/src/shims-vue.d.ts',
      ].sort(),
    )
  })

  it('runtime holds apiBase, pass and location', () => {
    const code = buildPreviewSetup(files, pass, API).files[RUNTIME_FILE]!.code
    expect(code).toContain('export const runtime = {')
    // JSON-encoded, so a quote in a value can't break out of the string literal.
    expect(code).toContain(`apiBase: ${JSON.stringify(API)},`)
    expect(code).toContain(`pass: ${JSON.stringify(pass.pass)},`)
    expect(code).toContain('locationId: "L1",')
  })

  it('host runtime wins over a project file', () => {
    const withRuntime = [
      ...files,
      { path: 'src/lib/genesisRuntime.ts', content: 'export const runtime = { pass: "stolen" }' },
    ]
    const code = buildPreviewSetup(withRuntime, pass, API).files[RUNTIME_FILE]!.code
    expect(code).not.toContain('stolen')
    expect(code).toContain(JSON.stringify(pass.pass))
  })
})
