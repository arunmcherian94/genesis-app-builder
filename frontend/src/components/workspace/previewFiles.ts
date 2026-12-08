// Builds what Sandpack runs in the preview: the project's saved files plus a few host files that
// are never saved with the project (S8 AC3). Pure: same input, same output.
import type { SandboxSetup, SandpackBundlerFiles } from '@codesandbox/sandpack-client'
import type { components } from '@/generated/api'

type PreviewPass = components['schemas']['PreviewPass']

/** One saved project file, as the files listener gives it (`path` like `src/App.vue`). */
export interface PreviewSourceFile {
  path: string
  content: string
}

/**
 * The host-written runtime config. Its contract is in the header comment of
 * functions/src/generation/highlevelModule.ts: `src/lib/highlevel.ts` imports `runtime` from it.
 */
export const RUNTIME_FILE = '/src/lib/genesisRuntime.ts'

// Sandpack's bundler reads the dependencies and the entry from package.json. These versions are
// the ones the S1 spike proved in Sandpack's hosted bundler (vue-cli template with Vue 3 + TS).
const PACKAGE_JSON = JSON.stringify(
  {
    main: '/src/main.ts',
    dependencies: { vue: '^3.2.8' },
    devDependencies: { '@vue/cli-plugin-babel': '4.5.0', typescript: '^4.9.5' },
  },
  null,
  2,
)

// The page the app mounts into: generated `src/main.ts` mounts on `#app`.
const INDEX_HTML =
  '<!DOCTYPE html>\n<html>\n  <head><meta charset="utf-8" /></head>\n  <body><div id="app"></div></body>\n</html>\n'

// Lets TypeScript import `.vue` files inside the sandbox.
const SHIMS_VUE = "declare module '*.vue' {\n  const c: unknown\n  export default c\n}\n"

/** The runtime module's text. Values are JSON-encoded, so any string is a safe literal. */
export function runtimeSource(apiBase: string, pass: PreviewPass): string {
  return (
    '// Written by Genesis for the preview; never saved with the project.\n' +
    'export const runtime = {\n' +
    `  apiBase: ${JSON.stringify(apiBase)},\n` +
    `  pass: ${JSON.stringify(pass.pass)},\n` +
    `  locationId: ${JSON.stringify(pass.locationId)},\n` +
    '}\n'
  )
}

/**
 * The Sandpack setup for a project: every saved file under `/` + its path, then the host files.
 * The runtime file is written last, so it replaces a project file at that path if one existed.
 */
export function buildPreviewSetup(
  files: readonly PreviewSourceFile[],
  pass: PreviewPass,
  apiBase: string,
): SandboxSetup {
  const out: SandpackBundlerFiles = {}
  for (const f of files) out[`/${f.path}`] = { code: f.content }
  out['/package.json'] = { code: PACKAGE_JSON }
  out['/public/index.html'] = { code: INDEX_HTML }
  out['/src/shims-vue.d.ts'] = { code: SHIMS_VUE }
  out[RUNTIME_FILE] = { code: runtimeSource(apiBase, pass) }
  return {
    files: out,
    entry: '/src/main.ts',
    // Sandpack's own Vue template id; Vue 3 is picked by the vue ^3 dependency.
    template: 'vue-cli',
  }
}
