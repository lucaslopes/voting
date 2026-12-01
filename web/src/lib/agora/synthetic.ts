/**
 * Reproducible private utility maps and an isolated grid oracle.
 *
 * The synthetic agents are explicit fixtures, not fitted human preference
 * models. The 5% budget simplex is finite and the optimum is exact on that grid
 * only. The PRNG is deterministic within this PWA; it is not bit-identical to
 * the Python implementation's Mersenne Twister.
 */
import type { AgoraScenario, RoundCritique, RoundMetrics, SyntheticProfile } from '@/types'

export const PROJECTS = ['Parks', 'Transport', 'Community spaces'] as const

export const GRID: [number, number, number][] = (() => {
  const points: [number, number, number][] = []
  for (let a = 0; a <= 100; a += 5) {
    for (let b = 0; b <= 100 - a; b += 5) points.push([a, b, 100 - a - b])
  }
  return points
})()

function createRandom(seed: number): () => number {
  let state = (seed >>> 0) + 0x6d2b79f5
  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function choice<T>(random: () => number, values: T[]): T {
  return values[Math.floor(random() * values.length)]
}

export function proposalId(point: readonly number[]): string {
  return point.map((value) => `${Math.trunc(value).toString().padStart(3, '0')}`).join('-')
}

export function pointFromId(key: string): [number, number, number] {
  const parts = key.split('-').map(Number)
  return [parts[0], parts[1], parts[2]]
}

function distance(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, index) => sum + (value - b[index]) ** 2, 0)
}

export function nearest(point: readonly number[]): [number, number, number] {
  let best = GRID[0]
  let bestDistance = distance(point, best)
  for (const candidate of GRID.slice(1)) {
    const next = distance(point, candidate)
    if (next < bestDistance || (next === bestDistance && comparePoints(candidate, best) < 0)) {
      best = candidate
      bestDistance = next
    }
  }
  return [...best]
}

function comparePoints(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function maxBy<T>(items: T[], key: (item: T) => number[]): T {
  let best = items[0]
  let bestKey = key(best)
  for (const item of items.slice(1)) {
    const candidateKey = key(item)
    if (compareDescending(candidateKey, bestKey) > 0) {
      best = item
      bestKey = candidateKey
    }
  }
  return best
}

function compareDescending(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

export function profiles(seed: number, scenario: AgoraScenario): SyntheticProfile[] {
  const random = createRandom(seed)
  let ideals: number[][] = [
    [70, 20, 10],
    [65, 25, 10],
    [15, 70, 15],
    [20, 65, 15],
    [20, 20, 60],
  ]
  if (scenario === 'shared_priorities') {
    ideals = [
      [45, 35, 20],
      [40, 40, 20],
      [35, 45, 20],
      [40, 30, 30],
      [30, 40, 30],
    ]
  }
  const output: SyntheticProfile[] = []
  for (const [index, idealRaw] of ideals.entries()) {
    const ideal = nearest(idealRaw.map((value) => value + choice(random, [-5, 0, 5])))
    const compromise = nearest([35, 35, 30].map((value) => value + choice(random, [-5, 0, 5])))
    const amplitude = scenario === 'hard_tradeoffs' ? 0.35 : 0.85
    const person: SyntheticProfile = {
      id: `avatar-${index + 1}`,
      name: ['Ada', 'Bruno', 'Cleo', 'Davi', 'Emi'][index],
      ideal,
      compromise,
      compromise_weight: amplitude,
      width: 15,
      compromise_width: 24,
      floor_project: index % 3,
      floor: scenario === 'hard_tradeoffs' ? 30 : 15,
      opinion: '',
    }
    person.opinion =
      `My preferred allocation is ${describe(ideal)}. I can also support ${describe(compromise)} ` +
      `as a ${amplitude > 0.5 ? 'strong' : 'reluctant'} compromise. ` +
      `I object strongly when ${PROJECTS[person.floor_project]} receives less than ${person.floor}%. ` +
      'Small deviations are acceptable; large deviations lose my support.'
    output.push(person)
  }
  return output
}

export function describe(point: readonly number[]): string {
  return PROJECTS.map((name, index) => `${name} ${point[index]}%`).join(', ')
}

export function utility(profile: SyntheticProfile, point: readonly number[]): number {
  const bump = (center: readonly number[], width: number) =>
    Math.exp(-distance(point, center) / (2 * width ** 2))
  let value = Math.max(bump(profile.ideal, profile.width), profile.compromise_weight * bump(profile.compromise, profile.compromise_width))
  if (point[profile.floor_project] < profile.floor) value *= 0.25
  return value
}

export function avatarProposal(
  profile: SyntheticProfile,
  previous: readonly number[] | null,
  roundIndex: number,
): [number, number, number] {
  if (previous === null) {
    return maxBy(GRID, (point) => [utility(profile, point), -point[0], -point[1], -point[2]])
  }
  const weight = Math.min(0.8, 0.12 * roundIndex)
  return maxBy(GRID, (point) => [
    utility(profile, point) - (weight * point.reduce((sum, value, index) => sum + Math.abs(value - previous[index]), 0)) / 100,
    -point[0],
    -point[1],
    -point[2],
  ])
}

export function candidatePool(
  proposals: readonly (readonly number[])[],
  previous: readonly number[] | null,
  critiques: RoundCritique[],
  roundIndex: number,
): Record<string, number[]> {
  void roundIndex
  const pool = new Map<string, number[]>()
  const add = (point: readonly number[]) => pool.set(proposalId(point), [...point])
  proposals.forEach(add)
  if (previous !== null) {
    add(previous)
    add(nearest(proposals.reduce((sum, point) => sum.map((value, index) => value + point[index] / proposals.length), [0, 0, 0])))
    for (const point of proposals) add(nearest(point.map((value, index) => (value + previous[index]) / 2)))
    for (const critique of critiques) {
      if (critique.satisfied) continue
      const candidate = [...previous]
      let donor = -1
      let donorValue = -1
      for (let index = 0; index < 3; index++) {
        if (index !== critique.project_index && candidate[index] > donorValue) {
          donor = index
          donorValue = candidate[index]
        }
      }
      if (donor === -1) continue
      const move = Math.min(10, candidate[donor])
      candidate[critique.project_index] += move
      candidate[donor] -= move
      add(nearest(candidate))
    }
  }
  const sorted = [...pool.keys()].sort()
  return Object.fromEntries(sorted.map((key) => [key, pool.get(key)!]))
}

export function critique(profile: SyntheticProfile, point: readonly number[]): RoundCritique {
  const preferred = maxBy(GRID, (candidate) => [utility(profile, candidate), -candidate[0], -candidate[1], -candidate[2]])
  let index = 0
  let difference = preferred[0] - point[0]
  for (let candidate = 1; candidate < 3; candidate++) {
    if (preferred[candidate] - point[candidate] > difference) {
      index = candidate
      difference = preferred[candidate] - point[candidate]
    }
  }
  const satisfied = utility(profile, point) >= 0.65
  return {
    avatar: profile.id,
    project_index: index,
    satisfied,
    text: satisfied
      ? 'I can support this allocation.'
      : `Please consider more funding for ${PROJECTS[index]}; my current support is limited.`,
  }
}

export function evaluate(
  profiles_: SyntheticProfile[],
  point: readonly number[],
  welfare: 'mean' | 'maximin',
): Omit<RoundMetrics, 'preference_mae'> {
  const welfareAt = (candidate: readonly number[]) => {
    const values = profiles_.map((profile) => utility(profile, candidate))
    return welfare === 'mean'
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : Math.min(...values)
  }
  const optimum = maxBy(GRID, (candidate) => [
    welfareAt(candidate),
    -candidate[0],
    -candidate[1],
    -candidate[2],
  ])
  const values = profiles_.map((profile) => utility(profile, point))
  const best = welfareAt(optimum)
  const achieved = welfareAt(point)
  const regrets = profiles_.map((profile, index) => Math.max(...GRID.map((candidate) => utility(profile, candidate))) - values[index])
  return {
    utilities: Object.fromEntries(profiles_.map((profile, index) => [profile.id, values[index]])),
    mean_utility: values.reduce((sum, value) => sum + value, 0) / values.length,
    minimum_utility: Math.min(...values),
    approval_fraction: values.filter((value) => value >= 0.65).length / values.length,
    max_regret: Math.max(...regrets),
    welfare,
    achieved,
    oracle_value: best,
    oracle_allocation: [...optimum],
    oracle_gap: Math.max(0, best - achieved),
    grid_candidates: GRID.length,
  }
}
