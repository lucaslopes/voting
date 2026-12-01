import { fault } from '@/i18n/messages'
import type { BudgetLayoutResult, BudgetNode, Identifier } from '@/types'
import { ballotFieldsMatch } from './ballot-fields'

const projectColors = ['#337157', '#aa573b', '#8c6b16', '#667ca2', '#7c628c', '#538b85', '#aa666d']

export function budgetColor(node: BudgetNode, index: number): string {
  return node.color ?? projectColors[index % projectColors.length]
}

export interface LayoutRequest {
  tree: BudgetNode
  allocations?: Record<Identifier, number>
  total?: number
  target?: Identifier | null
  value?: number | null
}

export function distribute(units: number, weights: number[]): number[] {
  if (!Number.isInteger(units) || units < 0) throw fault('error.allocationUnits')
  if (!weights.length) return []
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const quotas = weights.map((weight) => units * (total ? weight / total : 1 / weights.length))
  const rounded = quotas.map(Math.floor)
  const remainder = units - rounded.reduce((sum, value) => sum + value, 0)
  const order = quotas
    .map((quota, index) => ({ index, fraction: quota - rounded[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let index = 0; index < remainder; index++) rounded[order[index].index] += 1
  return rounded
}

export function treeIndex(tree: BudgetNode): {
  nodes: Map<Identifier, BudgetNode>
  parents: Map<Identifier, BudgetNode>
  leaves: Set<Identifier>
} {
  const nodes = new Map<Identifier, BudgetNode>()
  const parents = new Map<Identifier, BudgetNode>()
  const leaves = new Set<Identifier>()
  const visit = (node: BudgetNode) => {
    nodes.set(node.id, node)
    if (!node.children.length) leaves.add(node.id)
    for (const child of node.children) {
      parents.set(child.id, node)
      visit(child)
    }
  }
  visit(tree)
  return { nodes, parents, leaves }
}

export function budgetSlots(tree: BudgetNode): { required: Set<Identifier>; remainders: Set<Identifier> } {
  const { nodes, leaves } = treeIndex(tree)
  return { required: leaves, remainders: new Set([...nodes.keys()].filter((id) => !leaves.has(id))) }
}

/** Validate percentages of each parent and derive absolute leaf percentages. */
export function allocationVector(
  tree: BudgetNode,
  allocations: Record<Identifier, number>,
): Record<Identifier, number> {
  const expected = new Set<Identifier>()
  const result: Record<Identifier, number> = {}
  const visit = (node: BudgetNode, weight: number) => {
    if (!node.children.length) {
      result[node.id] = weight
      return
    }
    const values: number[] = []
    for (const child of node.children) {
      expected.add(child.id)
      const value = allocations[child.id]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
        throw fault('error.projectAllocation')
      }
      values.push(value)
    }
    if (Math.abs(values.reduce((sum, value) => sum + value, 0) - 100) > 0.000001) {
      throw fault('error.allocationTotal', { project: node.name })
    }
    node.children.forEach((child, index) => visit(child, (weight * values[index]) / 100))
  }
  visit(tree, 100)
  if (Object.keys(allocations).length !== expected.size || ![...expected].every((id) => id in allocations)) {
    throw fault('error.allocationIds')
  }
  return result
}

function absoluteFor(
  tree: BudgetNode,
  allocations: Record<Identifier, number>,
  total: number,
): Record<Identifier, { percent: number; amount: number }> {
  const absolute: Record<Identifier, { percent: number; amount: number }> = {}
  const derive = (node: BudgetNode, share: number) => {
    absolute[node.id] = { percent: share, amount: (share * total) / 100 }
    for (const child of node.children) {
      derive(child, (share * (allocations[child.id] ?? 0)) / 100)
    }
  }
  derive(tree, 100)
  return absolute
}

/** Equal sibling shares, expressed in exact basis points. */
export function defaultAllocations(tree: BudgetNode): Record<Identifier, number> {
  const allocations: Record<Identifier, number> = {}
  const visit = (node: BudgetNode) => {
    if (!node.children.length) return
    const units = distribute(10000, node.children.map(() => 1))
    node.children.forEach((child, index) => {
      allocations[child.id] = units[index] / 100
      visit(child)
    })
  }
  visit(tree)
  return allocations
}

export function layout(request: LayoutRequest): BudgetLayoutResult {
  const total = request.total ?? 100000
  const values: Record<Identifier, number> = { ...(request.allocations ?? {}) }
  const { nodes, parents } = treeIndex(request.tree)
  const globallyEmpty = Object.keys(values).length === 0

  if (globallyEmpty) {
    for (const node of nodes.values()) {
      if (!node.children.length) continue
      const units = distribute(10000, node.children.map(() => 1))
      node.children.forEach((child, index) => {
        values[child.id] = units[index] / 100
      })
    }
  }

  allocationVector(request.tree, values)

  if (request.target) {
    if (!parents.has(request.target)) throw fault('error.allocationRoot')
    if (typeof request.value !== 'number' || !Number.isFinite(request.value)) {
      throw fault('error.allocationMissing')
    }
    const siblings = parents.get(request.target)!.children
    const others = siblings.filter((child) => child.id !== request.target)
    const targetUnits = others.length ? Math.round(request.value * 100) : 10000
    if (targetUnits < 0 || targetUnits > 10000) throw fault('error.shareRange')
    values[request.target] = targetUnits / 100
    if (others.length) {
      const remainder = distribute(10000 - targetUnits, others.map((child) => values[child.id]))
      others.forEach((child, index) => {
        values[child.id] = remainder[index] / 100
      })
    }
  }

  allocationVector(request.tree, values)
  return { allocations: values, absolute: absoluteFor(request.tree, values, total) }
}

/** Optimistic local projection while a slider is moving. */
export function previewLayout({
  tree,
  total,
  allocations,
  target,
  value,
}: {
  tree: BudgetNode
  total: number
  allocations: Record<Identifier, number>
  target?: Identifier | null
  value?: number | null
}): BudgetLayoutResult {
  const next = { ...allocations }
  if (target !== undefined && target !== null) {
    const { parents } = treeIndex(tree)
    const parent = parents.get(target)
    if (!parent) throw fault('error.allocationRoot')
    const others = parent.children.filter((child) => child.id !== target)
    const targetUnits = others.length ? Math.round(Number(value) * 100) : 10000
    next[target] = targetUnits / 100
    const units = distribute(10000 - targetUnits, others.map((child) => next[child.id] ?? 0))
    others.forEach((child, index) => {
      next[child.id] = units[index] / 100
    })
  }
  return { allocations: next, absolute: absoluteFor(tree, next, total) }
}

export function resultLayout({
  tree,
  percentages,
  total = 100000,
}: {
  tree: BudgetNode
  percentages: Record<Identifier, number>
  total?: number
}): BudgetLayoutResult {
  const { required, remainders } = budgetSlots(tree)
  if (!ballotFieldsMatch(percentages, required, remainders)) throw fault('error.resultLayout')
  const absolute: Record<Identifier, { percent: number; amount: number }> = {}

  function shareFor(id: string, fallback: number): number {
    const share = percentages[id] ?? fallback
    if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 100) {
      throw fault('error.resultShare')
    }
    return share
  }

  const collect = (node: BudgetNode): number => {
    let share: number
    if (node.children.length) {
      share = node.children.reduce((sum, child) => sum + collect(child), shareFor(node.id, 0))
    } else {
      share = shareFor(node.id, -1)
    }
    absolute[node.id] = { percent: share, amount: (share * total) / 100 }
    return share
  }

  const sum = collect(tree)
  if (Math.abs(sum - 100) > 0.001) throw fault('error.resultLayout')

  const allocations: Record<Identifier, number> = {}
  const remaining: Record<Identifier, number> = {}
  const relative = (node: BudgetNode) => {
    const parentShare = absolute[node.id].percent
    if (node.children.length && parentShare) remaining[node.id] = ((percentages[node.id] ?? 0) / parentShare) * 100
    for (const child of node.children) {
      allocations[child.id] = parentShare ? (absolute[child.id].percent / parentShare) * 100 : 0
      relative(child)
    }
  }
  relative(tree)
  return { allocations, absolute, remaining }
}

export function findNode(tree: BudgetNode, id: Identifier): BudgetNode | null {
  if (tree.id === id) return tree
  for (const child of tree.children) {
    const found = findNode(child, id)
    if (found) return found
  }
  return null
}

export function countNodes(tree: BudgetNode): number {
  return 1 + tree.children.reduce((sum, child) => sum + countNodes(child), 0)
}

export function treeDepth(tree: BudgetNode, depth = 0): number {
  return tree.children.reduce((max, child) => Math.max(max, treeDepth(child, depth + 1)), depth)
}

export function cloneTree(tree: BudgetNode): BudgetNode {
  return {
    id: tree.id,
    name: tree.name,
    color: tree.color,
    children: tree.children.map(cloneTree),
  }
}
