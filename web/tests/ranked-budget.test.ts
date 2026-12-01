import { describe, expect, it } from 'vitest'
import type { BudgetNode } from '@/types'
import { defaultAllocations, resultLayout } from '@/lib/budget'
import { prioritiesFromAllocations, rankedBudgetLayout } from '@/lib/ranked-budget'

const leaf = (id: string): BudgetNode => ({ id, name: id, color: null, children: [] })
const tree = { ...leaf('budget'), children: [{ ...leaf('parks'), children: [leaf('trees'), leaf('benches')] }, leaf('library')] }
const priority = (id: string, percent: number) => ({ id, percent })

describe('budget priorities', () => {
  it('takes each share from the remainder, including at lower levels', () => {
    const model = {
      budget: [priority('parks', 62), priority('library', 49)],
      parks: [priority('trees', 50), priority('benches', 25)],
    }
    const layout = rankedBudgetLayout(tree, model, 100_000)
    expect(layout.allocations).toEqual({ parks: 62, trees: 50, benches: 12.5, library: 18.62 })
    expect(layout.available.library).toBe(38_000)
    expect(layout.remaining).toEqual({ parks: 37.5, budget: 19.38 })
    expect(layout.ballot).toEqual({ trees: 31, benches: 7.75, library: 18.62, parks: 23.25, budget: 19.38 })
    expect(Object.values(layout.ballot).reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
    const result = resultLayout({ tree, total: 100_000, percentages: layout.ballot })
    expect(result.absolute.parks.amount).toBeCloseTo(62_000)
    expect(result.remaining?.parks).toBeCloseTo(37.5)
    expect(result.remaining?.budget).toBeCloseTo(19.38)
  })

  it('reorders the same sliders without exposing ranking through ciphertext field order', () => {
    const before = { budget: [priority('parks', 100), priority('library', 49)], parks: [priority('trees', 65), priority('benches', 100)] }
    const after = { ...before, budget: [...before.budget].reverse() }
    const first = rankedBudgetLayout(tree, before, 100_000)
    const second = rankedBudgetLayout(tree, after, 100_000)
    expect(first.ballot.library).toBe(0)
    expect(second.ballot.library).toBe(49)
    expect(second.absolute.parks.percent).toBe(51)
    expect(Object.keys(first.ballot)).toEqual(Object.keys(second.ballot))
    expect(Object.keys(first.ballot)).toEqual(['trees', 'benches', 'library', 'budget', 'parks'])
    expect(first.ballot.budget).toBe(0)
  })

  it('keeps lower-level choices visible when their parent receives zero', () => {
    const layout = rankedBudgetLayout(tree, { budget: [priority('parks', 0), priority('library', 100)], parks: [priority('trees', 20), priority('benches', 100)] }, 100_000)
    expect(layout.absolute.parks.amount).toBe(0)
    expect(layout.absolute.trees.amount).toBe(0)
    expect(layout.allocations.trees).toBe(20)
  })

  it('converts legacy local shares and rejects missing and duplicate priorities', () => {
    const ranked = prioritiesFromAllocations(tree)
    expect(rankedBudgetLayout(tree, ranked, 1).allocations).toEqual(defaultAllocations(tree))
    expect(() => rankedBudgetLayout(tree, { ...ranked, budget: [priority('parks', 10), priority('parks', 30)] }, 1)).toThrow(/project IDs/)
    expect(() => rankedBudgetLayout(tree, { ...ranked, extra: [] }, 1)).toThrow(/project IDs/)
    expect(() => rankedBudgetLayout(tree, { ...ranked, budget: [priority('parks', 101), priority('library', 30)] }, 1)).toThrow(/between 0 and 100/)
  })
})
