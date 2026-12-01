import { describe, expect, it } from 'vitest'

import { schulze } from '@/lib/agora/social-choice'

describe('Schulze method', () => {
  it('finds a Condorcet winner', () => {
    const result = schulze(
      { a: [], b: [], c: [] },
      [
        { a: 3, b: 2, c: 1 },
        { a: 1, b: 3, c: 2 },
        { a: 3, b: 2, c: 1 },
      ],
    )
    expect(result.winner).toBe('a')
    expect(result.ties).toEqual(['a'])
    expect(result.pairwise.a.b).toBe(2)
    expect(result.pairwise.b.a).toBe(1)
    expect(result.strongest_paths.a.c).toBeGreaterThanOrEqual(result.strongest_paths.c.a)
  })

  it('breaks ties lexicographically and reports all co-winners', () => {
    const result = schulze(
      { beta: [], alpha: [] },
      [
        { alpha: 1, beta: 2 },
        { alpha: 2, beta: 1 },
      ],
    )
    expect(result.ties).toEqual(['alpha', 'beta'])
    expect(result.winner).toBe('alpha')
    expect(result.tie_break).toMatch(/Lexicographic/)
  })

  it('handles a single candidate', () => {
    const result = schulze({ only: [] }, [{ only: 1 }])
    expect(result.winner).toBe('only')
    expect(result.ties).toEqual(['only'])
  })
})
