import type { SchulzeElection } from '@/types'

/** Schulze strongest-path election over complete score ballots. */
export function schulze(candidates: Record<string, unknown>, ballots: Record<string, number>[]): SchulzeElection {
  const names = Object.keys(candidates).sort()
  const pairwise: Record<string, Record<string, number>> = {}
  const paths: Record<string, Record<string, number>> = {}
  for (const a of names) {
    pairwise[a] = {}
    paths[a] = {}
  }
  for (const a of names) {
    for (const b of names) {
      pairwise[a][b] = ballots.reduce((sum, row) => sum + (row[a] > row[b] ? 1 : 0), 0)
    }
  }
  for (const a of names) {
    for (const b of names) {
      paths[a][b] = a !== b && pairwise[a][b] > pairwise[b][a] ? pairwise[a][b] : 0
    }
  }
  for (const middle of names) {
    for (const source of names) {
      if (source === middle) continue
      for (const target of names) {
        if (target === source || target === middle) continue
        paths[source][target] = Math.max(
          paths[source][target],
          Math.min(paths[source][middle], paths[middle][target]),
        )
      }
    }
  }
  const winners = names.filter((a) => names.every((b) => a === b || paths[a][b] >= paths[b][a]))
  return {
    winner: winners[0],
    ties: winners,
    pairwise,
    strongest_paths: paths,
    tie_break: 'Lexicographic allocation ID among Schulze co-winners',
  }
}
