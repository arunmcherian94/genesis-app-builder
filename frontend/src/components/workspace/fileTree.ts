export interface TreeNode {
  name: string
  /** Full path for a file; the folder's own path (no trailing slash) for a folder. */
  path: string
  kind: 'file' | 'folder'
  children: TreeNode[]
}

/** Folders first, then files, each alphabetical. */
function sortNodes(nodes: TreeNode[]): void {
  nodes.sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1,
  )
  for (const n of nodes) sortNodes(n.children)
}

/** A nested tree built from `a/b/c.ts` style paths. */
export function buildTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode[] = []
  for (const p of paths) {
    const parts = p.split('/')
    let level = root
    parts.forEach((name, i) => {
      const path = parts.slice(0, i + 1).join('/')
      const isFile = i === parts.length - 1
      let node = level.find((n) => n.name === name && n.kind === (isFile ? 'file' : 'folder'))
      if (!node) {
        node = { name, path, kind: isFile ? 'file' : 'folder', children: [] }
        level.push(node)
      }
      level = node.children
    })
  }
  sortNodes(root)
  return root
}

export interface TreeRow {
  node: TreeNode
  depth: number
}

/** The tree as a flat list of rows (folders always open), ready to render with indentation. */
export function flattenTree(nodes: readonly TreeNode[], depth = 0): TreeRow[] {
  return nodes.flatMap((node) => [{ node, depth }, ...flattenTree(node.children, depth + 1)])
}
