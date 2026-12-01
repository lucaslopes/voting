import { reactive } from 'vue'
import { describe, expect, it } from 'vitest'

import type { AgoraSettings } from '@/types'
import { translateMessage } from '@/i18n/catalogs'
import { approve, createSession, nextRound, proposalBudget, view } from '@/lib/agora/agora'
import { GRID, profiles, utility } from '@/lib/agora/synthetic'

const settings: AgoraSettings = {
  seed: 7,
  scenario: 'different_priorities',
  mode: 'synthetic',
  welfare: 'mean',
  max_rounds: 5,
}

describe('synthetic Agora laboratory', () => {
  it('creates deterministic profiles for a seed', () => {
    const first = createSession(settings, { hasKey: false })
    const second = createSession(settings, { hasKey: false })
    expect(first.profiles).toHaveLength(5)
    expect(first.profiles).toEqual(second.profiles)
    expect(first.profiles.map((profile) => profile.name)).toEqual(['Ada', 'Bruno', 'Cleo', 'Davi', 'Emi'])
    expect(first.profiles[0].ideal.reduce((sum, value) => sum + value, 0)).toBe(100)
    expect(first.profiles[0].opinion).toMatch(/preferred allocation/)
  })

  it('changes the fixtures when the scenario changes', () => {
    const different = profiles(11, 'different_priorities')
    const shared = profiles(11, 'shared_priorities')
    expect(different).not.toEqual(shared)
    expect(GRID).toHaveLength(231)
    expect(GRID.every((point) => point.reduce((sum, value) => sum + value, 0) === 100)).toBe(true)
  })

  it('validates session settings and live mode credentials', () => {
    expect(() => createSession({ ...settings, seed: -1 }, { hasKey: false })).toThrow(/Seed/)
    expect(() => createSession({ ...settings, max_rounds: 1 }, { hasKey: false })).toThrow(/Round limit/)
    expect(() => createSession({ ...settings, mode: 'jev' }, { hasKey: false })).toThrow(/TypeSafe API key/)
    expect(createSession({ ...settings, mode: 'jev' }, { hasKey: true }).settings.mode).toBe('jev')
  })

  it('runs synthetic rounds with valid metrics and stops at the limit', async () => {
    let session = createSession(settings, { hasKey: false })
    for (let index = 0; index < settings.max_rounds && session.status === 'ready'; index++) {
      session = await nextRound(session, false, { hasKey: false })
    }
    expect(session.status).toBe('finished')
    expect(session.rounds.length).toBeGreaterThan(0)
    expect(session.rounds.length).toBeLessThanOrEqual(settings.max_rounds)
    for (const round of session.rounds) {
      expect(round.allocation.reduce((sum, value) => sum + value, 0)).toBe(100)
      expect(round.ballots).toHaveLength(5)
      expect(round.metrics.grid_candidates).toBe(231)
      expect(round.metrics.oracle_value).toBeGreaterThanOrEqual(round.metrics.achieved)
      expect(round.metrics.oracle_allocation.reduce((sum, value) => sum + value, 0)).toBe(100)
      expect(round.election.winner).toBe(round.winner)
      expect(round.critiques).toHaveLength(5)
    }
    const last = session.rounds[session.rounds.length - 1]
    expect(session.stop_reason).toBeTruthy()
    expect(utility(session.profiles[0], last.allocation)).toBeGreaterThan(0)
  })

  it('exposes a synthetic view without private persona fields', () => {
    const session = createSession(settings, { hasKey: false })
    const publicView = view(session)
    expect(publicView.synthetic).toBe(true)
    expect(publicView.avatars).toHaveLength(5)
    expect(publicView.projects).toEqual(['Parks', 'Transport', 'Community spaces'])
    expect('profiles' in publicView).toBe(false)
    expect(publicView.disclosure).toMatch(/synthetic/)
  })

  it('turns an approved round into a budget draft without casting a ballot', async () => {
    let session = createSession(settings, { hasKey: false })
    session = await nextRound(session, false, { hasKey: false })
    const { proposal, session: approved } = approve(session)
    expect(approved.approved).toBe(true)
    expect(approved.status).toBe('approved')
    expect(proposal.draft.kind).toBe('budget')
    expect(proposal.draft.budget?.children).toHaveLength(3)
    expect(Object.keys(proposal.allocations).length).toBeGreaterThan(3)
    expect(translateMessage('en-US', proposal.message)).toMatch(/no ballot was submitted/)
    expect(proposal.draft.description).toMatch(/No votes have been cast/)
  })

  it('accepts Vue reactive sessions from the store', async () => {
    const session = reactive(createSession(settings, { hasKey: false }))
    const next = await nextRound(session, false, { hasKey: false })
    expect(next).not.toBe(session)
    expect(next.rounds).toHaveLength(1)
    const { session: approved } = approve(reactive(next))
    expect(approved.status).toBe('approved')
  })

  it('requires a completed round before approval', () => {
    const session = createSession(settings, { hasKey: false })
    expect(() => approve(session)).toThrow(/Complete a round/)
  })

  it('builds a balanced budget proposal tree', () => {
    const { tree, allocations } = proposalBudget([40, 35, 25])
    expect(tree.children).toHaveLength(3)
    expect(tree.children[0].children[0].children).toHaveLength(2)
    const projects = tree.children.map((child) => allocations[child.id])
    expect(projects).toEqual([40, 35, 25])
    expect(projects.reduce((sum, value) => sum + value, 0)).toBe(100)
  })
})
