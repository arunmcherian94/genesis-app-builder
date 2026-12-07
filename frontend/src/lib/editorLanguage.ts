/** The Monaco language id for a file path, by extension. */
export function languageFor(path: string): string {
  const dot = path.lastIndexOf('.')
  const ext = dot === -1 ? '' : path.slice(dot + 1).toLowerCase()
  switch (ext) {
    case 'ts':
      return 'typescript'
    // Monaco has no Vue mode; HTML highlights the template and script blocks well enough.
    case 'vue':
      return 'html'
    case 'json':
      return 'json'
    case 'css':
      return 'css'
    case 'md':
      return 'markdown'
    default:
      return 'plaintext'
  }
}
