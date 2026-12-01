import 'fake-indexeddb/auto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deleteDB, openDB } from 'idb'
import { reactive } from 'vue'

import type { AgoraSession, Ballot, ElectionRecord, Profile } from '@/types'
import { IndexedDbRepository, clearAllLocalData } from '@/lib/db'

const repository = new IndexedDbRepository()

const profile: Profile = {
  id: 'p1',
  email: 'one@example.org',
  name: 'One',
  created_at: '2024-01-01T00:00:00.000Z',
  color: '#527b64',
}

const election: ElectionRecord = {
  id: 'e1',
  creator: profile.email,
  definition: {
    kind: 'rating',
    question: 'Question?',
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
  private_key: {
    n: '9'.repeat(200),
    g: '1' + '9'.repeat(199),
    lambda: '8'.repeat(200),
    mu: '7'.repeat(200),
  },
  result: null,
  votes_counted: 0,
}

const ballot: Ballot = {
  election_id: election.id,
  voter: profile.email,
  revision: election.revision,
  public_key: election.public_key,
  submitted_at: '2024-01-01T01:00:00.000Z',
  ciphertexts: { score: '12345' },
}

beforeAll(async () => {
  await clearAllLocalData()
})

afterAll(async () => {
  await clearAllLocalData()
})

describe('IndexedDB repository', () => {
  it('stores Vue reactive values without DataCloneError', async () => {
    await repository.putProfile(reactive({ ...profile }))
    await repository.setSetting('app-settings', reactive({ active_profile_id: profile.id, onboarded: true }))
    expect(await repository.getProfile(profile.id)).toEqual(profile)
    expect(await repository.getSetting('app-settings')).toEqual({
      active_profile_id: profile.id,
      onboarded: true,
    })
  })

  it('stores and indexes elections and ballots', async () => {
    await repository.putElection(structuredClone(election))
    await repository.putBallot(structuredClone(ballot))
    expect(await repository.getElection(election.id)).toEqual(election)
    expect(await repository.listBallots(election.id)).toEqual([ballot])
    expect(await repository.getBallot(election.id, profile.email)).toEqual(ballot)
    expect(await repository.getBallot(election.id, 'missing@example.org')).toBeUndefined()
  })

  it('stores Agora sessions', async () => {
    const session: AgoraSession = {
      id: 's1',
      settings: {
        seed: 1,
        scenario: 'different_priorities',
        mode: 'synthetic',
        welfare: 'mean',
        max_rounds: 3,
      },
      profiles: [],
      rounds: [],
      pending: null,
      status: 'ready',
      approved: false,
      stop_reason: null,
    }
    await repository.putAgora(session)
    expect(await repository.getAgora('s1')).toEqual(session)
    expect(await repository.listAgora()).toEqual([session])
  })

  it('deletes the workspace and reopens cleanly', async () => {
    await clearAllLocalData()
    expect(await repository.listProfiles()).toEqual([])
    expect(await repository.listElections()).toEqual([])
    expect(await repository.listBallots()).toEqual([])
    expect(await repository.listAgora()).toEqual([])
  })

  it('lets the workspace retry after an IndexedDB open error', async () => {
    await clearAllLocalData()
    const newer = await openDB('common-ground', 2)
    newer.close()
    try {
      await expect(repository.listProfiles()).rejects.toMatchObject({ name: 'VersionError' })
    } finally {
      await deleteDB('common-ground')
    }
    expect(await repository.listProfiles()).toEqual([])
  })
})
