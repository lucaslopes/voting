import type { MessageKey } from '@/i18n/messages'
import type { BudgetNode, BudgetPriorities } from '@/types'
import { MAX_DEPTH, MAX_NODES, MAX_SIBLINGS } from '@/types'
import { allocationVector, budgetSlots, defaultAllocations, treeIndex } from './budget'
import { prioritiesFromAllocations, rankedBudgetLayout } from './ranked-budget'
import { routeHref, type PracticeKind } from './routes'

export type DemoKind = PracticeKind
export type DemoBallot = { kind: 'rating'; value: number } | { kind: 'budget'; value: BudgetPriorities; tree?: BudgetNode }

export interface DemoBallots {
  rating: number | null
  budget: BudgetPriorities | null
  budgetTree?: BudgetNode
}

export const demoDecisions = {
  rating: {
    kind: 'rating', href: routeHref('rating'), type: 'common.kindRating', title: 'demo.ratingTitle',
    description: 'demo.ratingDescription', action: 'demo.ratingAction', view: 'demo.ratingView', cover: `${import.meta.env.BASE_URL}practice-bike-lane.webp`,
  },
  budget: {
    kind: 'budget', href: routeHref('budget'), type: 'common.kindBudget', title: 'demo.budgetTitle',
    description: 'demo.budgetDescription', action: 'demo.budgetAction', view: 'demo.budgetView', cover: `${import.meta.env.BASE_URL}practice-square.webp`,
  },
} as const

export const demoBudgetTotal = 100_000
export const demoBudgetCurrency = 'BRL'

type SampleProject = Omit<BudgetNode, 'name' | 'children'> & { name: MessageKey; children: SampleProject[] }
function sample(id: string, name: MessageKey, color: string | null, children: SampleProject[] = []): SampleProject {
  return { id, name, color, children }
}

const demoBudget = sample('praca', 'demo.squareBudget', null, [
  sample('arvores', 'demo.projectTrees', '#337157', [
    sample('plantio', 'demo.projectPlanting', '#337157'),
    sample('sombra', 'demo.projectShade', '#709360', [
      sample('pergolados', 'demo.projectPergolas', '#547e56'),
      sample('bancos', 'demo.projectBenches', '#ac7549'),
    ]),
  ]),
  sample('lazer', 'demo.projectRecreation', '#aa573b', [
    sample('parquinho', 'demo.projectPlayground', '#aa573b'),
    sample('quadra', 'demo.projectSports', '#826b97'),
  ]),
  sample('acessibilidade', 'demo.projectAccess', '#8c6b16', [
    sample('rampas', 'demo.projectRamps', '#8c6b16'),
    sample('caminhos', 'demo.projectPaths', '#627a9c'),
  ]),
])

const sampleNames = new Map([...treeIndex(demoBudget).nodes].map(([id, node]) => [id, node.name as MessageKey]))

export function localizedDemoBudget(translate: (key: MessageKey) => string, tree: BudgetNode = demoBudget): BudgetNode {
  function visit(node: BudgetNode): BudgetNode {
    const key = sampleNames.get(node.id)
    return { ...node, name: key ? translate(key) : node.name, children: node.children.map(visit) }
  }
  return visit(tree)
}

export function reconcileDemoPriorities(tree: BudgetNode, priorities: BudgetPriorities): BudgetPriorities {
  return Object.fromEntries([...treeIndex(tree).nodes.values()].filter((node) => node.children.length).map((node) => {
    const previous = (priorities[node.id] ?? []).filter(({ id }) => node.children.some((child) => child.id === id))
    const added = node.children.filter(({ id }) => !previous.some((entry) => entry.id === id))
    return [node.id, [...previous, ...added.map(({ id }) => ({ id, percent: 0 }))]]
  }))
}

function fromLegacyShares(shares: Record<string, number>): BudgetPriorities {
  const legacyTree = { ...demoBudget, children: demoBudget.children.map((child) => ({ ...child, children: [] })) }
  allocationVector(legacyTree, shares)
  return prioritiesFromAllocations(demoBudget, { ...defaultAllocations(demoBudget), ...shares })
}

export function initialDemoPriorities(): BudgetPriorities {
  return fromLegacyShares({ arvores: 34, lazer: 33, acessibilidade: 33 })
}

const exampleVotes = [
  { rating: 55, budget: { arvores: 45, lazer: 30, acessibilidade: 25 } },
  { rating: 75, budget: { arvores: 30, lazer: 40, acessibilidade: 30 } },
  { rating: 90, budget: { arvores: 35, lazer: 20, acessibilidade: 45 } },
]
const exampleBudgets = exampleVotes.map(({ budget }) => demoBudgetVector(fromLegacyShares(budget)))
export const exampleVoteCount = exampleVotes.length

const ratingKey = 'common-ground-demo-v1-rating'
const budgetKey = 'common-ground-demo-v2-budget'
const customKey = 'common-ground-demo-v3-budget'
const legacyBudgetKey = 'common-ground-demo-v1-budget'

function decodeRating(raw: string | null): number | null {
  try {
    const value = raw === null ? null : JSON.parse(raw)
    return Number.isInteger(value) && value >= 0 && value <= 100 ? value : null
  } catch {
    return null
  }
}

function decodeOldBudget(ranked: string | null, legacy: string | null): BudgetPriorities | null {
  try {
    if (ranked !== null) {
      const priorities = JSON.parse(ranked)
      demoBudgetVector(priorities)
      return priorities
    }
    return legacy === null ? null : fromLegacyShares(JSON.parse(legacy))
  } catch {
    return null
  }
}

function validDemoTree(tree: BudgetNode): boolean {
  const ids = new Set<string>()
  function visit(node: BudgetNode, depth: number): boolean {
    if (!node || typeof node.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(node.id) || ids.has(node.id) ||
      depth > MAX_DEPTH || ids.size >= MAX_NODES || typeof node.name !== 'string' || !node.name.trim() || node.name.length > 80 ||
      (node.color !== null && (typeof node.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(node.color))) ||
      !Array.isArray(node.children) || node.children.length > MAX_SIBLINGS) return false
    ids.add(node.id)
    return node.children.every((child) => visit(child, depth + 1))
  }
  return tree?.id === demoBudget.id && visit(tree, 0)
}

export function readDemoBallots(fallback: DemoBallots = { rating: null, budget: null }): DemoBallots {
  let stored
  try {
    const storage = localStorage
    stored = {
      rating: storage.getItem(ratingKey),
      budget: storage.getItem(customKey),
      ranked: storage.getItem(budgetKey),
      legacy: storage.getItem(legacyBudgetKey),
    }
  } catch {
    return fallback
  }
  const rating = decodeRating(stored.rating)
  try {
    if (stored.budget !== null) {
      const { tree, priorities } = JSON.parse(stored.budget)
      if (tree === undefined || validDemoTree(tree)) {
        rankedBudgetLayout(tree ?? demoBudget, priorities, demoBudgetTotal)
        return tree
          ? { rating, budget: priorities, budgetTree: tree }
          : { rating, budget: priorities }
      }
    }
  } catch { /* Fall back to the original example. */ }
  return { rating, budget: decodeOldBudget(stored.ranked, stored.legacy) }
}

export function persistDemoBallot(ballot: DemoBallot): boolean {
  try {
    const storage = localStorage
    let key: string
    let value: string
    if (ballot.kind === 'budget') {
      if (ballot.tree && !validDemoTree(ballot.tree)) return false
      rankedBudgetLayout(ballot.tree ?? demoBudget, ballot.value, demoBudgetTotal)
      key = customKey
      value = JSON.stringify({ tree: ballot.tree, priorities: ballot.value })
    } else {
      if (!Number.isInteger(ballot.value) || ballot.value < 0 || ballot.value > 100) return false
      key = ratingKey
      value = JSON.stringify(ballot.value)
    }
    storage.setItem(key, value)
    return storage.getItem(key) === value
  } catch {
    return false
  }
}

export function demoRatingResult(vote: number): number {
  return exampleVotes.reduce((sum, sample) => sum + sample.rating, vote) / (exampleVoteCount + 1)
}

export function demoBudgetVector(vote: BudgetPriorities): Record<string, number> {
  return rankedBudgetLayout(demoBudget, vote, demoBudgetTotal).ballot
}

export function demoBudgetResult(vote: BudgetPriorities, tree?: BudgetNode): Record<string, number> {
  const own = rankedBudgetLayout(tree ?? demoBudget, vote, demoBudgetTotal).ballot
  const examples = tree ? exampleBudgets.map((ballot) => remapExample(ballot, tree)) : exampleBudgets
  return Object.fromEntries(Object.entries(own).map(([id, value]) => [
    id, examples.reduce((sum, budget) => sum + (budget[id] ?? 0), value) / (exampleVoteCount + 1),
  ]))
}

function remapExample(ballot: Record<string, number>, tree: BudgetNode): Record<string, number> {
  const { required, remainders } = budgetSlots(tree)
  const { parents } = treeIndex(demoBudget)
  const result: Record<string, number> = {}
  for (const [id, share] of Object.entries(ballot)) {
    let target = id
    while (!required.has(target) && !remainders.has(target)) target = parents.get(target)?.id ?? tree.id
    result[target] = (result[target] ?? 0) + share
  }
  return result
}
