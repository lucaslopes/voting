import { afterEach, describe, expect, it, vi } from 'vitest'
import { demoBudgetResult, demoBudgetVector, demoRatingResult, initialDemoPriorities, localizedDemoBudget, persistDemoBallot, readDemoBallots, reconcileDemoPriorities } from '@/lib/demo'
import { rankedBudgetLayout } from '@/lib/ranked-budget'

function useMockStorage(): Map<string, string> {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
  return storage
}

afterEach(() => vi.unstubAllGlobals())

describe('practice voting', () => {
  it('combines final shares, including exact nested remainders, with the three sample ballots', () => {
    const value = initialDemoPriorities()
    value.praca[0].percent = 62
    value.praca[1].percent = 49
    value.praca[2].percent = 0
    const vector = demoBudgetVector(value)
    expect(vector.praca).toBe(19.38)
    expect(Object.values(vector).reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
    const average = demoBudgetResult(value)
    expect(average.praca).toBeCloseTo(19.38 / 4)
    expect(Object.values(average).reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
    expect(demoRatingResult(99)).toBe(79.75)
    expect(demoRatingResult(0)).toBe(55)
  })

  it('retains old practice votes and restores saved rankings independently of the rating vote', () => {
    const storage = useMockStorage()
    expect(readDemoBallots()).toEqual({ rating: null, budget: null })
    persistDemoBallot({ kind: 'rating', value: 0 })
    storage.set('common-ground-demo-v1-budget', JSON.stringify({ arvores: 65, lazer: 18, acessibilidade: 17 }))
    const old = readDemoBallots().budget!
    const oldShares = demoBudgetVector(old)
    expect(oldShares.plantio + oldShares.pergolados + oldShares.bancos).toBeCloseTo(65)
    expect(oldShares.parquinho + oldShares.quadra).toBeCloseTo(18)
    old.praca.reverse()
    persistDemoBallot({ kind: 'budget', value: old })
    expect(readDemoBallots()).toEqual({ rating: 0, budget: old })
    storage.delete('common-ground-demo-v3-budget')
    storage.set('common-ground-demo-v2-budget', '{}')
    expect(readDemoBallots()).toEqual({ rating: 0, budget: null })
  })

  it('reports failure when browser storage silently ignores a write', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    expect(persistDemoBallot({ kind: 'budget', value: initialDemoPriorities() })).toBe(false)
    expect(persistDemoBallot({ kind: 'rating', value: 50 })).toBe(false)
  })

  it('keeps the old budget if a newer snapshot cannot be read', () => {
    const storage = useMockStorage()
    const previous = initialDemoPriorities()
    storage.set('common-ground-demo-v2-budget', JSON.stringify(previous))
    storage.set('common-ground-demo-v3-budget', JSON.stringify({ priorities: {} }))
    expect(readDemoBallots().budget).toEqual(previous)
    expect(persistDemoBallot({ kind: 'budget', value: {} })).toBe(false)
    expect(readDemoBallots().budget).toEqual(previous)
  })

  it('handles storage denial gracefully', () => {
    const denied = () => { throw new Error('Storage denied') }
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied })
    expect(readDemoBallots()).toEqual({ rating: null, budget: null })
    expect(persistDemoBallot({ kind: 'rating', value: 50 })).toBe(false)
  })

  it('saves personal slices and preserves the full budget when combining them with sample votes', () => {
    useMockStorage()
    const tree = localizedDemoBudget((key) => key)
    tree.children.splice(1, 1)
    tree.children.push({ id: 'community-garden', name: 'Community garden', color: null, children: [] })
    const priorities = reconcileDemoPriorities(tree, initialDemoPriorities())
    expect(priorities.praca.map(({ id }) => id)).toEqual(['arvores', 'acessibilidade', 'community-garden'])
    expect(priorities.lazer).toBeUndefined()
    priorities.praca[1].percent = 50
    priorities.praca[2].percent = 50
    const { ballot } = rankedBudgetLayout(tree, priorities, 100_000)
    expect(ballot['community-garden']).toBe(16.5)
    expect(ballot.praca).toBe(16.5)
    expect(persistDemoBallot({ kind: 'budget', value: priorities, tree })).toBe(true)
    expect(readDemoBallots()).toEqual({ rating: null, budget: priorities, budgetTree: tree })
    const result = demoBudgetResult(priorities, tree)
    expect(result['community-garden']).toBe(16.5 / 4)
    expect(result.praca).toBe((16.5 + 30 + 40 + 20) / 4)
    expect(Object.values(result).reduce((sum, share) => sum + share, 0)).toBeCloseTo(100)
  })
})
