import { fault } from '@/i18n/messages'
import type { BudgetLayoutResult, BudgetNode, BudgetPriorities, Identifier } from '@/types'
import { SCALE } from '@/types'
import { allocationVector, budgetSlots, defaultAllocations } from './budget'

export interface RankedBudgetLayout extends BudgetLayoutResult {
  remaining: Record<Identifier, number>
  available: Record<Identifier, number>
  ballot: Record<Identifier, number>
}

/** Convert absolute sibling shares, such as an imported template, to independent remainder sliders. */
export function prioritiesFromAllocations(
  tree: BudgetNode,
  shares = defaultAllocations(tree),
): BudgetPriorities {
  allocationVector(tree, shares)
  const priorities: BudgetPriorities = {}
  const visit = (node: BudgetNode) => {
    if (!node.children.length) return
    let remaining = 100
    priorities[node.id] = node.children.map((child) => {
      const requested = shares[child.id]
      const percent = remaining > 0 ? Math.min(100, (requested * 100) / remaining) : 0
      remaining = Math.max(0, remaining - requested)
      visit(child)
      return { id: child.id, percent }
    })
  }
  visit(tree)
  return priorities
}

/** Use fixed point units of the full budget so the final encrypted slots add up exactly. */
export function rankedBudgetLayout(tree: BudgetNode, priorities: BudgetPriorities, total: number): RankedBudgetLayout {
  const result: RankedBudgetLayout = { allocations: {}, absolute: {}, remaining: {}, available: {}, ballot: {} }
  const money = (units: number) => (units / (100 * SCALE)) * total
  const visited = new Set<string>()
  const visit = (node: BudgetNode, units: number) => {
    result.absolute[node.id] = { percent: units / SCALE, amount: money(units) }
    if (!node.children.length) {
      result.ballot[node.id] = units / SCALE
      return
    }

    visited.add(node.id)
    const projects = new Map(node.children.map((child) => [child.id, child]))
    const order = priorities[node.id]
    if (!Array.isArray(order) || order.length !== projects.size) throw fault('error.allocationIds')
    let unallocated = units
    let relative = 100
    for (const preference of order) {
      const child = projects.get(preference?.id)
      if (!child) throw fault('error.allocationIds')
      projects.delete(child.id)
      const percent = preference.percent
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw fault('error.projectAllocation')
      const allocation = Math.round((unallocated * percent) / 100)
      const intendedShare = (relative * percent) / 100
      result.available[child.id] = money(unallocated)
      result.allocations[child.id] = units > 0 ? (allocation / units) * 100 : intendedShare
      relative -= intendedShare
      unallocated -= allocation
      visit(child, allocation)
    }
    result.remaining[node.id] = units > 0 ? (unallocated / units) * 100 : relative
    // Include even zero remainders so exported ciphertext fields disclose no priority or percentage.
    result.ballot[node.id] = unallocated / SCALE
  }
  visit(tree, 100 * SCALE)
  if (Object.keys(priorities).length !== visited.size || ![...visited].every((id) => Object.hasOwn(priorities, id))) {
    throw fault('error.allocationIds')
  }
  const { required, remainders } = budgetSlots(tree)
  // Keep the same field order in exported JSON regardless of a voter's private ranking.
  result.ballot = Object.fromEntries([...required, ...remainders].map((id) => [id, result.ballot[id]]))
  return result
}

export function copyPriorities(value: BudgetPriorities): BudgetPriorities {
  return Object.fromEntries(Object.entries(value).map(([id, order]) => [id, order.map((entry) => ({ ...entry }))]))
}
