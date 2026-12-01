import { reactive } from 'vue'
import { describe, expect, it } from 'vitest'

import type { BudgetNode } from '@/types'
import {
  allocationVector,
  cloneTree,
  countNodes,
  defaultAllocations,
  distribute,
  findNode,
  layout,
  previewLayout,
  resultLayout,
  treeDepth,
  treeIndex,
} from '@/lib/budget'

function node(id: string, name: string, children: BudgetNode[] = []): BudgetNode {
  return { id, name, color: null, children }
}

function tree(): BudgetNode {
  return node('0'.repeat(32), 'Community budget', [
    node('1'.repeat(32), 'Parks', [
      node('2'.repeat(32), 'Gardens'),
      node('3'.repeat(32), 'Playgrounds'),
    ]),
    node('4'.repeat(32), 'Transport'),
  ])
}

describe('distribute', () => {
  it('splits integer units without losing any', () => {
    expect(distribute(10, [1, 1, 1])).toEqual([4, 3, 3])
    expect(distribute(100, [1, 1, 1]).reduce((sum, value) => sum + value, 0)).toBe(100)
    expect(distribute(0, [1, 2])).toEqual([0, 0])
    expect(distribute(7, [])).toEqual([])
  })

  it('rejects invalid unit counts', () => {
    expect(() => distribute(1.5, [1])).toThrow(/integer/)
    expect(() => distribute(-1, [1])).toThrow(/integer/)
  })
})

describe('allocation vectors', () => {
  it('derives absolute leaf percentages from nested sibling shares', () => {
    const allocations = {
      ['1'.repeat(32)]: 60,
      ['2'.repeat(32)]: 25,
      ['3'.repeat(32)]: 75,
      ['4'.repeat(32)]: 40,
    }
    expect(allocationVector(tree(), allocations)).toEqual({
      ['2'.repeat(32)]: 15,
      ['3'.repeat(32)]: 45,
      ['4'.repeat(32)]: 40,
    })
  })

  it('requires each sibling group to total 100%', () => {
    const allocations = {
      ['1'.repeat(32)]: 60,
      ['2'.repeat(32)]: 20,
      ['3'.repeat(32)]: 20,
      ['4'.repeat(32)]: 40,
    }
    expect(() => allocationVector(tree(), allocations)).toThrow(/Parks must sum to 100%/)
  })

  it('rejects missing, extra, and out-of-range shares', () => {
    const base = {
      ['1'.repeat(32)]: 50,
      ['2'.repeat(32)]: 50,
      ['3'.repeat(32)]: 50,
      ['4'.repeat(32)]: 50,
    }
    expect(() => allocationVector(tree(), { ...base, extra: 1 })).toThrow(/project IDs exactly/)
    expect(() => allocationVector(tree(), { ...base, ['4'.repeat(32)]: 101 })).toThrow(/between 0 and 100/)
  })

  it('creates equal sibling defaults at exact basis points', () => {
    const allocations = defaultAllocations(tree())
    expect(allocations['1'.repeat(32)]).toBe(50)
    expect(allocations['4'.repeat(32)]).toBe(50)
    expect(allocations['2'.repeat(32)]).toBe(50)
    expect(allocations['3'.repeat(32)]).toBe(50)
    expect(() => allocationVector(tree(), allocations)).not.toThrow()
  })
})

describe('layout', () => {
  it('fills in equal defaults when allocations are absent', () => {
    const result = layout({ tree: tree(), total: 1000 })
    expect(result.allocations['1'.repeat(32)]).toBe(50)
    expect(result.absolute['2'.repeat(32)]).toEqual({ percent: 25, amount: 250 })
    expect(result.absolute['0'.repeat(32)]).toEqual({ percent: 100, amount: 1000 })
  })

  it('redistributes siblings proportionally when a slider moves', () => {
    const current = defaultAllocations(tree())
    const result = layout({
      tree: tree(),
      allocations: current,
      total: 1000,
      target: '4'.repeat(32),
      value: 20,
    })
    expect(result.allocations['4'.repeat(32)]).toBe(20)
    expect(result.allocations['1'.repeat(32)]).toBe(80)
    expect(result.allocations['2'.repeat(32)]).toBe(50)
    expect(result.absolute['4'.repeat(32)]).toEqual({ percent: 20, amount: 200 })
  })

  it('can preview a slider without touching the source allocations', () => {
    const current = defaultAllocations(tree())
    const snapshot = { ...current }
    const result = previewLayout({
      tree: tree(),
      total: 100,
      allocations: current,
      target: '1'.repeat(32),
      value: 75,
    })
    expect(result.allocations['1'.repeat(32)]).toBe(75)
    expect(result.allocations['4'.repeat(32)]).toBe(25)
    expect(current).toEqual(snapshot)
  })

  it('rejects a slider target at the root', () => {
    expect(() =>
      layout({
        tree: tree(),
        allocations: defaultAllocations(tree()),
        target: '0'.repeat(32),
        value: 10,
      }),
    ).toThrow(/below the root/)
  })
})

describe('result layout', () => {
  it('expands absolute leaf results into relative sibling shares', () => {
    const result = resultLayout({
      tree: tree(),
      percentages: {
        ['2'.repeat(32)]: 10,
        ['3'.repeat(32)]: 40,
        ['4'.repeat(32)]: 50,
      },
      total: 1000,
    })
    expect(result.absolute['1'.repeat(32)]).toEqual({ percent: 50, amount: 500 })
    expect(result.allocations['2'.repeat(32)]).toBe(20)
    expect(result.allocations['3'.repeat(32)]).toBe(80)
    expect(result.allocations['4'.repeat(32)]).toBe(50)
  })

  it('requires leaf percentages to match the tree and total 100', () => {
    expect(() =>
      resultLayout({
        tree: tree(),
        percentages: {
          ['2'.repeat(32)]: 10,
          ['3'.repeat(32)]: 40,
          ['4'.repeat(32)]: 40,
        },
      }),
    ).toThrow(/total 100%/)
  })
})

describe('tree helpers', () => {
  it('indexes nodes, parents, and leaves', () => {
    const index = treeIndex(tree())
    expect(index.nodes.size).toBe(5)
    expect(index.leaves.size).toBe(3)
    expect(index.parents.get('2'.repeat(32))?.name).toBe('Parks')
    expect(index.parents.has('0'.repeat(32))).toBe(false)
  })

  it('finds nodes and counts size and depth', () => {
    expect(findNode(tree(), '3'.repeat(32))?.name).toBe('Playgrounds')
    expect(findNode(tree(), 'f'.repeat(32))).toBeNull()
    expect(countNodes(tree())).toBe(5)
    expect(treeDepth(tree())).toBe(2)
  })

  it('clones reactive trees without touching proxies', () => {
    const source = reactive(tree())
    const copy = cloneTree(source)
    expect(copy).toEqual(tree())
    expect(copy).not.toBe(source)
    copy.children[0].name = 'Changed'
    expect(source.children[0].name).toBe('Parks')
  })
})
