import { errorDetail, fault, msg, type Message } from '@/i18n/messages'
import type { Locale } from '@/i18n/catalogs'
import type {
  AgoraSession,
  Ballot,
  CommunityBundle,
  ElectionBackup,
  ElectionDraft,
  ElectionRecord,
  ElectionSummary,
  HealthStatus,
  Identifier,
  Profile,
  PublishedElection,
  VoteInput,
} from '@/types'
import { KEY_BITS } from '@/types'
import { allocationVector, budgetSlots } from './budget'
import { ballotFieldsMatch } from './ballot-fields'
import { rankedBudgetLayout } from './ranked-budget'
import { decryptTally, encryptVote, generateKeys, type GeneratedKeys } from './crypto'
import type { TallyInput, TallyResult } from './crypto-core'
import { verifyKeyPair } from './crypto-core'
import { canonicalJson, fingerprint } from './hash'
import { importBundle as importDefinitionBundle } from './imports'
import {
  nowIso,
  randomId,
  requireFinite,
  validateBackup,
  validateBallot,
  validateCommunityBundle,
  validateElectionDraft,
  validateElectionRecord,
  validatePublishedElection,
} from './validation'
import type { VotingRepository } from './db'

export interface CryptoBackend {
  generateKeys(bits: number): Promise<GeneratedKeys>
  encryptVote(publicKey: string, kind: 'rating' | 'budget', values: Record<string, number>): Promise<Record<string, string>>
  decryptTally(input: TallyInput): Promise<TallyResult>
}

const browserCrypto: CryptoBackend = { generateKeys, encryptVote, decryptTally }

export interface ImportResult {
  elections_added: number
  elections_updated: number
  ballots_added: number
  ballots_updated: number
  warnings: Message[]
}

function electionSlots(definition: ElectionDraft): { required: Set<Identifier>; remainders: Set<Identifier> } {
  if (definition.kind === 'rating') return { required: new Set(['score']), remainders: new Set() }
  if (!definition.budget) throw fault('error.budgetWithoutTree')
  return budgetSlots(definition.budget)
}

function matchesRevision(ballot: Ballot, election: PublishedElection): boolean {
  return ballot.election_id === election.id && ballot.revision === election.revision && ballot.public_key === election.public_key
}

function publicRecord(record: ElectionRecord): PublishedElection {
  const { private_key: _privateKey, ...rest } = record
  void _privateKey
  return rest
}

export class VotingService {
  private readonly repository: VotingRepository
  private readonly crypto: CryptoBackend
  private readonly keyBits: number

  constructor(repository: VotingRepository, crypto: CryptoBackend = browserCrypto, keyBits: number = KEY_BITS) {
    this.repository = repository
    this.crypto = crypto
    this.keyBits = keyBits
  }

  private async load(id: Identifier): Promise<ElectionRecord> {
    const raw = await this.repository.getElection(id)
    if (!raw) throw fault('error.decisionNotFound')
    const record = validateElectionRecord(raw)
    const revision = await fingerprint(record.definition)
    if (revision !== record.revision) {
      throw fault('error.revisionMismatch')
    }
    return record
  }

  private async owned(id: Identifier, profile: Profile): Promise<ElectionRecord> {
    const record = await this.load(id)
    if (record.creator !== profile.email) throw fault('error.ownerOnly')
    return record
  }

  private async ballotsFor(record: ElectionRecord): Promise<Ballot[]> {
    const all = await this.repository.listBallots(record.id)
    const { required, remainders } = electionSlots(record.definition)
    return all.filter(
      (ballot) =>
        matchesRevision(ballot, record) && ballotFieldsMatch(ballot.ciphertexts, required, remainders),
    )
  }

  async create(input: unknown, profile: Profile): Promise<PublishedElection> {
    const definition = validateElectionDraft(input)
    const keys = await this.crypto.generateKeys(this.keyBits)
    const record: ElectionRecord = {
      id: randomId(),
      creator: profile.email,
      definition,
      revision: await fingerprint(definition),
      created_at: nowIso(),
      closed_at: null,
      status: 'open',
      public_key: keys.public_key,
      private_key: keys.private_key,
      result: null,
      votes_counted: 0,
    }
    await this.repository.putElection(record)
    return publicRecord(record)
  }

  async edit(id: Identifier, input: unknown, profile: Profile): Promise<PublishedElection> {
    const record = await this.owned(id, profile)
    if (record.status !== 'open') throw fault('error.editClosed')
    const ballots = await this.repository.listBallots(record.id)
    if (ballots.length) throw fault('error.editAfterVote')
    const definition = validateElectionDraft(input)
    record.definition = definition
    record.revision = await fingerprint(definition)
    await this.repository.putElection(record)
    return publicRecord(record)
  }

  async vote(id: Identifier, vote: VoteInput, profile: Profile): Promise<{ submitted_at: string; message: string }> {
    const record = await this.load(id)
    if (record.status !== 'open') throw fault('error.voteClosed')
    const definition = record.definition
    let values: Record<string, number>
    if (definition.kind === 'rating') {
      if (vote.score === null || vote.score === undefined || vote.allocations || vote.priorities) {
        throw fault('error.ratingInput')
      }
      const score = requireFinite(vote.score, msg('field.rating'))
      if (!Number.isInteger(score) || score < 0 || score > 100) {
        throw fault('error.ratingRange')
      }
      values = { score }
    } else {
      if (vote.score !== undefined || Boolean(vote.allocations) === Boolean(vote.priorities)) {
        throw fault('error.budgetInput')
      }
      values = vote.priorities
        ? rankedBudgetLayout(definition.budget!, vote.priorities, definition.total_budget).ballot
        : allocationVector(definition.budget!, vote.allocations!)
    }
    const ciphertexts = await this.crypto.encryptVote(record.public_key, definition.kind, values)
    const submitted_at = nowIso()
    const ballot: Ballot = {
      election_id: record.id,
      voter: profile.email,
      revision: record.revision,
      public_key: record.public_key,
      submitted_at,
      ciphertexts,
    }
    await this.repository.putBallot(ballot)
    return { submitted_at, message: 'Encrypted ballot saved in this browser. Share it with the creator when ready.' }
  }

  async close(id: Identifier, profile: Profile): Promise<PublishedElection> {
    const record = await this.owned(id, profile)
    if (record.status === 'closed') return publicRecord(record)
    if (!record.private_key) {
      throw fault('error.restoreFirst')
    }
    const definition = record.definition
    const { required, remainders } = electionSlots(definition)
    const ballots = await this.ballotsFor(record)
    const tally = await this.crypto.decryptTally({
      public_key: record.public_key,
      private_key: record.private_key,
      expected: [...required],
      remainders: [...remainders],
      ballots,
      kind: definition.kind,
      total_budget: definition.total_budget,
    })
    record.status = 'closed'
    record.closed_at = nowIso()
    record.result = tally.result
    record.votes_counted = tally.count
    await this.repository.putElection(record)
    return publicRecord(record)
  }

  async backup(id: Identifier, profile: Profile): Promise<ElectionBackup> {
    const record = await this.owned(id, profile)
    if (!record.private_key) throw fault('error.noBackupKey')
    return { version: 1, record: structuredClone(record) }
  }

  async restore(input: unknown, profile: Profile): Promise<PublishedElection> {
    const backup = validateBackup(input)
    if (backup.record.creator !== profile.email) {
      throw fault('error.ownerRestore')
    }
    verifyKeyPair(backup.record.private_key!)
    const existingRaw = await this.repository.getElection(backup.record.id)
    if (existingRaw) {
      const existing = validateElectionRecord(existingRaw)
      if (canonicalJson(existing) === canonicalJson(backup.record)) return publicRecord(existing)
      const sameDecision =
        existing.revision === backup.record.revision &&
        existing.public_key === backup.record.public_key &&
        existing.creator === backup.record.creator
      if (!sameDecision) {
        throw fault('error.restoreConflict')
      }
      if (existing.private_key) {
        if (existing.private_key.lambda === backup.record.private_key!.lambda) return publicRecord(existing)
        throw fault('error.restoreKeyConflict')
      }
      // Add the owner key to a public record imported from a community bundle.
      existing.private_key = backup.record.private_key
      if (backup.record.status === 'closed' && existing.status === 'open') {
        existing.status = backup.record.status
        existing.closed_at = backup.record.closed_at
        existing.result = backup.record.result
        existing.votes_counted = backup.record.votes_counted
      }
      await this.repository.putElection(existing)
      return publicRecord(existing)
    }
    await this.repository.putElection(backup.record)
    return publicRecord(backup.record)
  }

  async catalogue(profile: Profile): Promise<ElectionSummary[]> {
    const records = await this.repository.listElections()
    const ballots = await this.repository.listBallots()
    const summaries: ElectionSummary[] = []
    for (const raw of records) {
      try {
        const record = validateElectionRecord(raw)
        const revision = await fingerprint(record.definition)
        if (revision !== record.revision) continue
        const is_owner = record.creator === profile.email
        const { required, remainders } = electionSlots(record.definition)
        const matching = ballots.filter(
          (ballot) =>
            matchesRevision(ballot, record) && ballotFieldsMatch(ballot.ciphertexts, required, remainders),
        )
        const votes_counted = record.status === 'closed' ? record.votes_counted : matching.length
        const anyBallots = ballots.some((ballot) => ballot.election_id === record.id)
        summaries.push({
          ...publicRecord(record),
          votes_counted,
          is_owner,
          has_voted: matching.some((ballot) => ballot.voter === profile.email),
          can_edit: is_owner && record.status === 'open' && !anyBallots,
        })
      } catch {
        // A malformed local record is ignored, matching the backend catalogue.
      }
    }
    return summaries.sort((a, b) => b.created_at.localeCompare(a.created_at))
  }

  async importBundle(input: unknown): Promise<ImportResult> {
    const bundle = validateCommunityBundle(input)
    const result: ImportResult = {
      elections_added: 0,
      elections_updated: 0,
      ballots_added: 0,
      ballots_updated: 0,
      warnings: [],
    }
    const known = new Map<string, ElectionRecord>()
    for (const record of await this.repository.listElections()) {
      try {
        known.set(record.id, record)
      } catch {
        // Ignore unreadable local rows.
      }
    }

    for (const election of bundle.elections) {
      const revision = await fingerprint(election.definition)
      if (revision !== election.revision) {
        result.warnings.push(msg('import.skipRevision', { id: election.id }))
        continue
      }
      const existing = known.get(election.id)
      if (!existing) {
        const record: ElectionRecord = structuredClone(election)
        await this.repository.putElection(record)
        known.set(record.id, record)
        result.elections_added += 1
        continue
      }
      if (existing.revision !== election.revision) {
        result.warnings.push(msg('import.skipConflict', { id: election.id }))
        continue
      }
      let changed = false
      if (election.status === 'closed' && existing.status === 'open' && !existing.private_key) {
        existing.status = election.status
        existing.closed_at = election.closed_at
        existing.result = election.result
        existing.votes_counted = election.votes_counted
        changed = true
      }
      if (changed) {
        await this.repository.putElection(existing)
        result.elections_updated += 1
      }
    }

    for (const ballot of bundle.ballots) {
      try {
        const validated = validateBallot(ballot)
        const election = known.get(validated.election_id)
        if (!election) continue
        if (validated.revision !== election.revision || validated.public_key !== election.public_key) {
          result.warnings.push(msg('import.skipBallotRevision', { id: validated.election_id }))
          continue
        }
        const { required, remainders } = electionSlots(election.definition)
        if (!ballotFieldsMatch(validated.ciphertexts, required, remainders)) {
          result.warnings.push(msg('import.skipBallotFields', { id: validated.election_id }))
          continue
        }
        const existing = await this.repository.getBallot(validated.election_id, validated.voter)
        if (existing && existing.submitted_at >= validated.submitted_at) continue
        await this.repository.putBallot(validated)
        if (existing) result.ballots_updated += 1
        else result.ballots_added += 1
      } catch (error) {
        result.warnings.push(msg('import.skipMalformed', { detail: errorDetail(error, 'import.invalidRecord') }))
      }
    }
    return result
  }

  async exportBundle(): Promise<CommunityBundle> {
    const records = await this.repository.listElections()
    const elections: PublishedElection[] = []
    for (const raw of records) {
      try {
        const record = validateElectionRecord(raw)
        const revision = await fingerprint(record.definition)
        if (revision !== record.revision) continue
        elections.push(publicRecord(record))
      } catch {
        // Keep a corrupt local record out of a shareable bundle.
      }
    }
    const byId = new Map(elections.map((election) => [election.id, { election, ...electionSlots(election.definition) }]))
    const ballots = (await this.repository.listBallots())
      .filter((ballot) => {
        const record = byId.get(ballot.election_id)
        return record !== undefined && matchesRevision(ballot, record.election) &&
          ballotFieldsMatch(ballot.ciphertexts, record.required, record.remainders)
      })
      .map((ballot) => structuredClone(ballot))
    return {
      format: 'common-ground-community',
      version: 1,
      exported_at: nowIso(),
      elections,
      ballots,
    }
  }

  async exportElectionBundle(id: Identifier): Promise<CommunityBundle> {
    const raw = await this.repository.getElection(id)
    if (!raw) throw fault('error.decisionNotFound')
    const record = validateElectionRecord(raw)
    const revision = await fingerprint(record.definition)
    if (revision !== record.revision) throw fault('error.revisionMismatch')
    const ballots = (await this.ballotsFor(record)).map((ballot) => structuredClone(ballot))
    return {
      format: 'common-ground-community',
      version: 1,
      exported_at: nowIso(),
      elections: [publicRecord(record)],
      ballots,
    }
  }

  async previewImport(input: unknown, locale?: Locale) {
    return importDefinitionBundle(input, locale)
  }

  async health(profile: Profile, storage?: HealthStatus['storage']): Promise<HealthStatus> {
    const records = await this.repository.listElections()
    const ballots = await this.repository.listBallots()
    const dates = [
      ...records.flatMap((record) => [record.created_at, record.closed_at]),
      ...ballots.map((ballot) => ballot.submitted_at),
    ].filter((value): value is string => Boolean(value))
    const latest = dates.sort().at(-1) ?? null
    return {
      status: 'ok',
      app_name: 'common-ground',
      email: profile.email,
      sync: {
        datasites: 1,
        elections: records.length,
        ballots: ballots.length,
        latest_change: latest,
      },
      storage,
    }
  }

  async listAgoraSessions(): Promise<AgoraSession[]> {
    return this.repository.listAgora()
  }

  async saveAgora(session: AgoraSession): Promise<void> {
    await this.repository.putAgora(session)
  }

  async loadAgora(id: string): Promise<AgoraSession> {
    const session = await this.repository.getAgora(id)
    if (!session) throw fault('error.agoraMissing')
    return session
  }

  async validateImportedElection(input: unknown): Promise<PublishedElection> {
    const election = validatePublishedElection(input)
    const revision = await fingerprint(election.definition)
    if (revision !== election.revision) throw fault('error.revisionMismatch')
    return election
  }
}
