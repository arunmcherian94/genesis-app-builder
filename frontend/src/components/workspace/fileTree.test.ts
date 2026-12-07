import { describe, expect, it } from 'vitest'
import { buildTree, flattenTree } from './fileTree'

describe('buildTree', () => {
  it('nests files under their folders', () => {
    const tree = buildTree(['src/components/A.vue', 'src/App.vue', 'app.manifest.json'])
    expect(tree.map((n) => n.name)).toEqual(['src', 'app.manifest.json'])
    const src = tree[0]!
    expect(src.path).toBe('src')
    expect(src.children.map((n) => n.name)).toEqual(['components', 'App.vue'])
    expect(src.children[0]!.children[0]).toMatchObject({
      name: 'A.vue',
      path: 'src/components/A.vue',
      kind: 'file',
    })
  })
  it('sorts folders first, then files alphabetically', () => {
    const tree = buildTree(['b.ts', 'a.ts', 'z/x.ts'])
    expect(tree.map((n) => n.name)).toEqual(['z', 'a.ts', 'b.ts'])
  })
  it('returns an empty tree for no paths', () => {
    expect(buildTree([])).toEqual([])
  })
})

describe('flattenTree', () => {
  it('lists rows depth first with their depth', () => {
    const rows = flattenTree(buildTree(['src/a.ts', 'b.ts']))
    expect(rows.map((r) => [r.node.path, r.depth])).toEqual([
      ['src', 0],
      ['src/a.ts', 1],
      ['b.ts', 0],
    ])
  })
})
