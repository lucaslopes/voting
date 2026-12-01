import { beforeAll, describe, expect, it } from 'vitest'

import type {
  AgoraSession,
  Ballot,
  ElectionDraft,
  ElectionRecord,
  PaillierPrivateKeyData,
  Profile,
} from '@/types'
import type { CryptoBackend } from '@/lib/elections'
import type { VotingRepository } from '@/lib/db'
import { VotingService } from '@/lib/elections'
import { encryptBallot, generateKeyPairData, tally } from '@/lib/crypto-core'

class MemoryRepository implements VotingRepository {
  profiles = new Map<string, Profile>()
  settings = new Map<string, unknown>()
  elections = new Map<string, ElectionRecord>()
  ballots = new Map<string, Ballot>()
  agora = new Map<string, AgoraSession>()

  async listProfiles() {
    return [...this.profiles.values()]
  }
  async getProfile(id: string) {
    return this.profiles.get(id)
  }
  async putProfile(profile: Profile) {
    this.profiles.set(profile.id, structuredClone(profile))
  }
  async getSetting<T>(key: string) {
    return this.settings.get(key) as T | undefined
  }
  async setSetting<T>(key: string, value: T) {
    this.settings.set(key, structuredClone(value))
  }
  async listElections() {
    return [...this.elections.values()].map((record) => structuredClone(record))
  }
  async getElection(id: string) {
    const record = this.elections.get(id)
    return record ? structuredClone(record) : undefined
  }
  async putElection(record: ElectionRecord) {
    this.elections.set(record.id, structuredClone(record))
  }
  async listBallots(electionId?: string) {
    return [...this.ballots.values()]
      .filter((ballot) => !electionId || ballot.election_id === electionId)
      .map((ballot) => structuredClone(ballot))
  }
  async getBallot(electionId: string, voter: string) {
    const ballot = this.ballots.get(`${electionId}|${voter}`)
    return ballot ? structuredClone(ballot) : undefined
  }
  async putBallot(ballot: Ballot) {
    this.ballots.set(`${ballot.election_id}|${ballot.voter}`, structuredClone(ballot))
  }
  async listAgora() {
    return [...this.agora.values()].map((session) => structuredClone(session))
  }
  async getAgora(id: string) {
    const session = this.agora.get(id)
    return session ? structuredClone(session) : undefined
  }
  async putAgora(session: AgoraSession) {
    this.agora.set(session.id, structuredClone(session))
  }
}

function profile(email: string, name = email.split('@')[0]): Profile {
  return {
    id: email,
    email,
    name,
    created_at: '2024-01-01T00:00:00.000Z',
    color: '#527b64',
  }
}

const owner = profile('owner@example.org', 'Owner')
const voterB = profile('b@example.org', 'B')
const voterC = profile('c@example.org', 'C')

const ratingDraft: ElectionDraft = {
  kind: 'rating',
  question: 'Should we build the park?',
  description: 'A shared green space.',
  lower_label: 'No',
  upper_label: 'Yes',
  budget: null,
  total_budget: 100000,
  currency: 'USD',
}

const budgetDraft: ElectionDraft = {
  kind: 'budget',
  question: 'How should we allocate the fund?',
  description: '',
  lower_label: 'Low',
  upper_label: 'High',
  budget: {
    id: '0'.repeat(32),
    name: 'Fund',
    color: null,
    children: [
      { id: '1'.repeat(32), name: 'Parks', color: null, children: [] },
      { id: '2'.repeat(32), name: 'Transit', color: null, children: [] },
    ],
  },
  total_budget: 1000,
  currency: 'EUR',
}

let keys: { public_key: string; private_key: PaillierPrivateKeyData }

const crypto: CryptoBackend = {
  async generateKeys() {
    return structuredClone(keys)
  },
  async encryptVote(publicKey, kind, values) {
    return encryptBallot(publicKey, kind, values)
  },
  async decryptTally(input) {
    return tally({ ...input })
  },
}

function service(repository: VotingRepository): VotingService {
  return new VotingService(repository, crypto, 512)
}

beforeAll(async () => {
  keys = await generateKeyPairData(512)
}, 60_000)

describe('election lifecycle', () => {
  it('mixes old ballots with ranked votes and carries group remainders through sharing and closure', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const root = '0'.repeat(32)
    const parks = '1'.repeat(32)
    const transit = '2'.repeat(32)
    const trees = '3'.repeat(32)
    const benches = '4'.repeat(32)
    const draft = structuredClone(budgetDraft)
    draft.budget!.children[0].children = [
      { id: trees, name: 'Trees', color: null, children: [] },
      { id: benches, name: 'Benches', color: null, children: [] },
    ]
    const election = await elections.create(draft, owner)
    await elections.vote(election.id, { allocations: { [parks]: 60, [transit]: 40, [trees]: 50, [benches]: 50 } }, owner)
    const lower = [{ id: trees, percent: 50 }, { id: benches, percent: 25 }]
    await elections.vote(election.id, { priorities: { [root]: [{ id: parks, percent: 62 }, { id: transit, percent: 49 }], [parks]: lower } }, voterB)
    await elections.vote(election.id, { priorities: { [root]: [{ id: transit, percent: 100 }, { id: parks, percent: 49 }], [parks]: lower } }, voterC)
    const bundle = await elections.exportElectionBundle(election.id)
    expect(bundle.ballots.map((ballot) => Object.keys(ballot.ciphertexts))).toEqual([
      [trees, benches, transit], [trees, benches, transit, root, parks], [trees, benches, transit, root, parks],
    ])
    expect(bundle.ballots.every((ballot) => !Object.hasOwn(ballot, 'priorities'))).toBe(true)
    const replica = service(new MemoryRepository())
    expect((await replica.importBundle(bundle)).ballots_added).toBe(3)
    expect((await replica.catalogue(voterB))[0].has_voted).toBe(true)
    const closed = await elections.close(election.id, owner)
    expect(closed.votes_counted).toBe(3)
    if (!closed.result || !('percentages' in closed.result)) throw new Error('Missing budget result')
    expect(closed.result.percentages[root]).toBeCloseTo(19.38 / 3)
    expect(closed.result.percentages[parks]).toBeCloseTo(23.25 / 3)
    expect(closed.result.percentages[transit]).toBeCloseTo((40 + 18.62 + 100) / 3)
    expect(closed.result.percentages[trees]).toBeCloseTo((30 + 31) / 3)
    expect((await replica.importBundle(await elections.exportElectionBundle(election.id))).elections_updated).toBe(1)
    expect((await replica.catalogue(voterB))[0].result).toEqual(closed.result)
  })

  it('creates, votes, and closes a rating election with three ballots', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)

    const created = await elections.create(ratingDraft, owner)
    expect(created.status).toBe('open')
    expect(created.creator).toBe(owner.email)
    expect(created.result).toBeNull()
    expect(created.public_key).toBe(keys.public_key)
    expect(created).not.toHaveProperty('private_key')
    expect((await repository.getElection(created.id))?.private_key).toBeDefined()

    await elections.vote(created.id, { score: 10 }, owner)
    await elections.vote(created.id, { score: 50 }, voterB)
    await elections.vote(created.id, { score: 90 }, voterC)

    const closed = await elections.close(created.id, owner)
    expect(closed.status).toBe('closed')
    expect(closed.result).toEqual({ average: 50 })
    expect(closed.votes_counted).toBe(3)
    expect(closed.closed_at).toBeTruthy()

    const summary = (await elections.catalogue(owner)).find((record) => record.id === created.id)!
    expect(summary.is_owner).toBe(true)
    expect(summary.has_voted).toBe(true)
    expect(summary.can_edit).toBe(false)
    expect(summary.result).toEqual({ average: 50 })
    expect((await repository.listBallots(created.id))).toHaveLength(3)
  })

  it('withholds a rating result with fewer than three ballots', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    await elections.vote(created.id, { score: 20 }, owner)
    await elections.vote(created.id, { score: 80 }, voterB)
    const closed = await elections.close(created.id, owner)
    expect(closed.status).toBe('closed')
    expect(closed.result).toBeNull()
    expect(closed.votes_counted).toBe(2)
  })

  it('tallies a hierarchical budget and returns amounts', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(budgetDraft, owner)
    await elections.vote(created.id, { allocations: { ['1'.repeat(32)]: 30, ['2'.repeat(32)]: 70 } }, owner)
    await elections.vote(created.id, { allocations: { ['1'.repeat(32)]: 50, ['2'.repeat(32)]: 50 } }, voterB)
    await elections.vote(created.id, { allocations: { ['1'.repeat(32)]: 70, ['2'.repeat(32)]: 30 } }, voterC)
    const closed = await elections.close(created.id, owner)
    expect(closed.result).toEqual({
      percentages: { ['1'.repeat(32)]: 50, ['2'.repeat(32)]: 50 },
      amounts: { ['1'.repeat(32)]: 500, ['2'.repeat(32)]: 500 },
    })
  })

  it('locks definitions after the first ballot and blocks non-owners', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    await expect(elections.edit(created.id, ratingDraft, voterB)).rejects.toThrow(/Only the creator/)
    await expect(elections.close(created.id, voterB)).rejects.toThrow(/Only the creator/)
    await elections.vote(created.id, { score: 50 }, voterB)
    await expect(elections.edit(created.id, { ...ratingDraft, question: 'Changed' }, owner)).rejects.toThrow(
      /locked after the first ballot/,
    )
  })

  it('rejects invalid ballots and closed elections', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    await expect(elections.vote(created.id, { score: 50.5 }, owner)).rejects.toThrow(/whole number/)
    await expect(elections.vote(created.id, { score: 50, allocations: {} }, owner)).rejects.toThrow(/only a score/)
    await expect(
      elections.vote(created.id, { allocations: { ['1'.repeat(32)]: 100 } }, owner),
    ).rejects.toThrow(/only a score/)
    await elections.vote(created.id, { score: 50 }, owner)
    await elections.close(created.id, owner)
    await expect(elections.vote(created.id, { score: 60 }, voterB)).rejects.toThrow(/closed/)
  })

  it('returns the original result when closing twice', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    await elections.vote(created.id, { score: 40 }, owner)
    const first = await elections.close(created.id, owner)
    const second = await elections.close(created.id, owner)
    expect(second).toEqual(first)
  })
})

describe('sharing, backup, and restore', () => {
  it('moves public data and encrypted ballots between repositories without private keys', async () => {
    const ownerRepository = new MemoryRepository()
    const ownerService = service(ownerRepository)
    const participantRepository = new MemoryRepository()
    const participantService = service(participantRepository)

    const created = await ownerService.create(ratingDraft, owner)
    const firstShare = await ownerService.exportElectionBundle(created.id)
    expect(firstShare.elections[0]).not.toHaveProperty('private_key')
    expect(firstShare.ballots).toEqual([])

    await participantService.importBundle(JSON.parse(JSON.stringify(firstShare)))
    expect(await participantRepository.getElection(created.id)).toBeDefined()
    await participantService.vote(created.id, { score: 77 }, voterB)

    const backShare = await participantService.exportElectionBundle(created.id)
    expect(backShare.ballots).toHaveLength(1)
    expect(backShare.ballots[0].voter).toBe(voterB.email)

    const merged = await ownerService.importBundle(JSON.parse(JSON.stringify(backShare)))
    expect(merged.ballots_added).toBe(1)
    const summary = (await ownerService.catalogue(owner)).find((record) => record.id === created.id)!
    expect(summary.votes_counted).toBe(1)
    expect(summary.has_voted).toBe(false)
    expect(summary.is_owner).toBe(true)
  })

  it('creates and restores an owner backup containing the decryption key', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(budgetDraft, owner)
    const backup = await elections.backup(created.id, owner)
    expect(backup.version).toBe(1)
    expect(backup.record.private_key).toBeDefined()
    await expect(elections.backup(created.id, voterB)).rejects.toThrow(/Only the creator/)

    const restoredRepository = new MemoryRepository()
    const restored = service(restoredRepository)
    const record = await restored.restore(JSON.parse(JSON.stringify(backup)), owner)
    expect(record.id).toBe(created.id)
    expect(record.result).toBeNull()
    expect((await restoredRepository.getElection(created.id))?.private_key?.lambda).toBe(
      backup.record.private_key?.lambda,
    )

    await restored.vote(created.id, { allocations: { ['1'.repeat(32)]: 25, ['2'.repeat(32)]: 75 } }, owner)
    await restored.vote(created.id, { allocations: { ['1'.repeat(32)]: 50, ['2'.repeat(32)]: 50 } }, voterB)
    await restored.vote(created.id, { allocations: { ['1'.repeat(32)]: 75, ['2'.repeat(32)]: 25 } }, voterC)
    const closed = await restored.close(created.id, owner)
    expect(closed.result).not.toBeNull()
  })

  it('adds an owner key when restoring over an imported public record', async () => {
    const ownerRepository = new MemoryRepository()
    const ownerService = service(ownerRepository)
    const created = await ownerService.create(ratingDraft, owner)
    await ownerService.vote(created.id, { score: 20 }, owner)
    await ownerService.vote(created.id, { score: 50 }, voterB)
    await ownerService.vote(created.id, { score: 80 }, voterC)
    await ownerService.close(created.id, owner)
    const backup = await ownerService.backup(created.id, owner)
    const publicBundle = await ownerService.exportElectionBundle(created.id)

    const freshRepository = new MemoryRepository()
    const fresh = service(freshRepository)
    await fresh.importBundle(JSON.parse(JSON.stringify(publicBundle)))
    expect((await freshRepository.getElection(created.id))?.private_key).toBeUndefined()

    const restored = await fresh.restore(JSON.parse(JSON.stringify(backup)), owner)
    expect(restored.status).toBe('closed')
    expect(restored.result).toEqual({ average: 50 })
    const record = await freshRepository.getElection(created.id)
    expect(record?.private_key?.lambda).toBe(backup.record.private_key?.lambda)
  })

  it('rejects a backup restored under another identity or with a corrupt key', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    const backup = await elections.backup(created.id, owner)
    const fresh = service(new MemoryRepository())
    await expect(fresh.restore(backup, voterB)).rejects.toThrow(/Only the decision creator/)
    const corrupt = structuredClone(backup)
    corrupt.record.private_key!.mu = '1'
    await expect(fresh.restore(corrupt, owner)).rejects.toThrow()
  })

  it('exports a workspace bundle without private keys or invalid records', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    await elections.create(budgetDraft, owner)
    const bundle = await elections.exportBundle()
    expect(bundle.format).toBe('common-ground-community')
    expect(bundle.version).toBe(1)
    expect(bundle.elections).toHaveLength(1)
    expect(bundle.elections[0]).not.toHaveProperty('private_key')
    expect(JSON.stringify(bundle)).not.toMatch(/lambda|private_key|"mu"/)
  })

  it('rejects bundles whose definition no longer matches its revision', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    const bundle = await elections.exportElectionBundle(created.id)
    bundle.elections[0].definition = { ...bundle.elections[0].definition, question: 'Tampered' }
    const result = await service(new MemoryRepository()).importBundle(bundle)
    expect(result.elections_added).toBe(0)
    expect(translateMessage('en-US', result.warnings[0])).toMatch(/revision/)
  })

  it('reports local health and validates imported public definitions', async () => {
    const repository = new MemoryRepository()
    const elections = service(repository)
    const created = await elections.create(ratingDraft, owner)
    await elections.vote(created.id, { score: 55 }, owner)
    const health = await elections.health(owner, { persisted: true, usage: 10, quota: 100 })
    expect(health.sync.elections).toBe(1)
    expect(health.sync.ballots).toBe(1)
    expect(health.storage?.persisted).toBe(true)
    expect(health.email).toBe(owner.email)

    const publication = await elections.validateImportedElection(
      (await elections.exportElectionBundle(created.id)).elections[0],
    )
    expect(publication.id).toBe(created.id)
  })
})
import { translateMessage } from '@/i18n/catalogs'
