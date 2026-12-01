import 'fake-indexeddb/auto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { ElectionSummary } from '@/types'
import { clearAllLocalData } from '@/lib/db'
import { useAppStore } from '@/stores/app'

const election: ElectionSummary = {
  id: 'e1',
  creator: 'alice@example.org',
  definition: {
    kind: 'rating',
    question: 'Which option?',
    description: '',
    lower_label: 'Low',
    upper_label: 'High',
    budget: null,
    total_budget: 100000,
    currency: 'USD',
  },
  revision: 'a'.repeat(64),
  created_at: '2024-01-01T00:00:00.000Z',
  closed_at: null,
  status: 'open',
  public_key: '9'.repeat(200),
  result: null,
  votes_counted: 0,
  is_owner: true,
  has_voted: false,
  can_edit: true,
}

beforeEach(async () => {
  setActivePinia(createPinia())
  await clearAllLocalData()
})

afterEach(async () => {
  useAppStore().clearNotice()
  await clearAllLocalData()
})

describe('app store profiles', () => {
  it('opens an empty workspace without creating or requiring a profile', async () => {
    const store = useAppStore()
    await store.initialize()

    expect(store.ready).toBe(true)
    expect(store.initializing).toBe(false)
    expect(store.profiles).toEqual([])
    expect(store.activeProfile).toBeNull()
    expect(store.elections).toEqual([])
  })

  it('drops unsaved vote drafts when switching profiles', async () => {
    const store = useAppStore()
    await store.initialize()
    await store.addProfile('Alice', 'alice@example.org')

    store.setScore(election, 91)
    expect(store.voteDrafts[election.id]?.score).toBe(91)

    await store.addProfile('Bob', 'bob@example.org')

    expect(store.activeProfile?.email).toBe('bob@example.org')
    expect(store.voteDrafts[election.id]).toBeUndefined()
  })
})
