import { fault, msg, type Message } from '@/i18n/messages'
import { ballotFieldsMatch } from './ballot-fields'
import { budgetSlots } from './budget'

type Field = string | Message
import {
  MAX_DEPTH,
  MAX_DESCRIPTION,
  MAX_NODES,
  MAX_SIBLINGS,
  MAX_TEXT,
  type AppSettings,
  type Ballot,
  type BudgetNode,
  type BudgetResult,
  type CommunityBundle,
  type ElectionBackup,
  type ElectionDraft,
  type ElectionKind,
  type ElectionRecord,
  type ElectionResult,
  type Identifier,
  type PaillierPrivateKeyData,
  type PaillierPublicKeyData,
  type PublishedElection,
  type RatingResult,
} from '@/types'

const ID_PATTERN = /^[a-f0-9]{32}$/
const REVISION_PATTERN = /^[a-f0-9]{64}$/
const EMAIL_PATTERN = /^[^/\\]+@[^/\\]+$/
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

export function nowIso(): string {
  return new Date().toISOString()
}

export function randomId(): Identifier {
  return crypto.randomUUID().replaceAll('-', '')
}

export function newBudgetNode(name = 'New project'): BudgetNode {
  return { id: randomId(), name, color: null, children: [] }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function requireRecord(value: unknown, label: Field): Record<string, unknown> {
  if (!isRecord(value)) throw fault('validation.object', { field: label })
  return value
}

export function requireText(
  value: unknown,
  label: Field,
  { min = 1, max = MAX_TEXT }: { min?: number; max?: number } = {},
): string {
  if (typeof value !== 'string') throw fault('validation.text', { field: label })
  const text = value.trim()
  if (text.length < min) throw fault('validation.required', { field: label })
  if (text.length > max) throw fault('validation.maximum', { field: label, max })
  return text
}

export function requireIdentifier(value: unknown, label: Field = msg('field.id')): Identifier {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw fault('validation.id', { field: label })
  }
  return value
}

export function requireEmail(value: unknown, label: Field = msg('field.email')): string {
  if (typeof value !== 'string') throw fault('validation.required', { field: label })
  const email = value.trim()
  if (email.length < 3 || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw fault('validation.email', { field: label })
  }
  return email
}

export function requireDate(value: unknown, label: Field): string {
  if (typeof value !== 'string') throw fault('validation.isoDate', { field: label })
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw fault('validation.isoDate', { field: label })
  return new Date(parsed).toISOString()
}

export function requireFinite(value: unknown, label: Field): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw fault('validation.finite', { field: label })
  }
  return value
}

function optionalColor(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !COLOR_PATTERN.test(value)) {
    throw fault('validation.color')
  }
  return value.toLowerCase()
}

export function validateBudgetTree(value: unknown, { requireProjects = true } = {}): BudgetNode {
  const seen = new Set<string>()
  let count = 0

  function visit(raw: unknown, depth: number, label: Field): BudgetNode {
    if (count >= MAX_NODES) throw fault('validation.maxNodes', { max: MAX_NODES })
    if (depth > MAX_DEPTH) throw fault('validation.maxDepth', { max: MAX_DEPTH })
    const item = requireRecord(raw, label)
    const id =
      item.id === undefined || item.id === null || item.id === ''
        ? randomId()
        : requireIdentifier(item.id, msg('field.withId', { field: label }))
    if (seen.has(id)) throw fault('validation.uniqueNodes')
    seen.add(id)
    count += 1
    const name = requireText(item.name, msg('field.withName', { field: label }))
    const color = optionalColor(item.color)
    if (item.children !== undefined && !Array.isArray(item.children)) {
      throw fault('validation.children')
    }
    const children = (item.children as unknown[] | undefined) ?? []
    if (children.length > MAX_SIBLINGS) {
      throw fault('validation.maxSiblings', { max: MAX_SIBLINGS })
    }
    return {
      id,
      name,
      color,
      children: children.map((child) => visit(child, depth + 1, msg('field.budgetNode'))),
    }
  }

  const root = visit(value, 0, msg('field.budgetRoot'))
  if (requireProjects && root.children.length === 0) {
    throw fault('validation.needsProject')
  }
  return root
}

function optionalLabel(value: unknown, fallback: string, label: Field): string {
  if (value === undefined || value === null) return fallback
  return requireText(value, label)
}

export function validateElectionDraft(input: unknown): ElectionDraft {
  const raw = requireRecord(input, msg('field.decision'))
  const kind = (raw.kind ?? 'rating') as ElectionKind
  if (kind !== 'rating' && kind !== 'budget') {
    throw fault('validation.kind')
  }
  const question = requireText(raw.question, msg('field.question'))
  const description =
    raw.description === undefined || raw.description === null
      ? ''
      : requireText(raw.description, msg('field.description'), { min: 0, max: MAX_DESCRIPTION })
  const lower_label = optionalLabel(raw.lower_label, 'Strongly disagree', msg('field.lowerLabel'))
  const upper_label = optionalLabel(raw.upper_label, 'Strongly agree', msg('field.upperLabel'))
  let budget: BudgetNode | null = null
  if (kind === 'rating') {
    if (raw.budget !== undefined && raw.budget !== null) {
      throw fault('validation.ratingHasTree')
    }
  } else {
    if (raw.budget === undefined || raw.budget === null) {
      throw fault('validation.needsProject')
    }
    budget = validateBudgetTree(raw.budget)
  }
  const total_budget =
    raw.total_budget === undefined || raw.total_budget === null
      ? 100000
      : requireFinite(raw.total_budget, msg('field.totalBudget'))
  if (total_budget <= 0 || total_budget > 1e12) {
    throw fault('validation.totalRange')
  }
  const currency = raw.currency === undefined || raw.currency === null ? 'USD' : String(raw.currency).trim()
  if (!/^[A-Z]{3}$/.test(currency)) throw fault('validation.currency')
  return {
    kind,
    question,
    description,
    lower_label,
    upper_label,
    budget,
    total_budget,
    currency,
  }
}

export function validatePublicKey(value: unknown, label: Field = msg('field.electionKey')): PaillierPublicKeyData {
  const raw = requireRecord(value, label)
  const n = requireText(raw.n, msg('field.keyModulus', { field: label }), { max: 1300 })
  const g = requireText(raw.g, msg('field.keyGenerator', { field: label }), { max: 1300 })
  if (!/^[0-9]+$/.test(n) || !/^[0-9]+$/.test(g)) {
    throw fault('validation.keyIntegers', { field: label })
  }
  if (n.length < 100 || n.length > 1300) throw fault('validation.keySize', { field: label })
  return { n, g }
}

export function validatePrivateKey(value: unknown): PaillierPrivateKeyData {
  const raw = requireRecord(value, msg('field.privateKey'))
  const publicPart = validatePublicKey(raw, msg('field.privateKey'))
  const lambda = requireText(raw.lambda, msg('field.keyLambda'), { max: 1300 })
  const mu = requireText(raw.mu, msg('field.keyMu'), { max: 1300 })
  if (!/^[0-9]+$/.test(lambda) || !/^[0-9]+$/.test(mu)) {
    throw fault('validation.privateKeyIntegers')
  }
  return { ...publicPart, lambda, mu }
}

function validateRatingResult(value: unknown): RatingResult {
  const raw = requireRecord(value, msg('field.ratingResult'))
  const average = requireFinite(raw.average, msg('field.ratingAverage'))
  if (average < 0 || average > 100) throw fault('validation.averageRange')
  return { average }
}

function validateBudgetResult(value: unknown, tree: BudgetNode): BudgetResult {
  const raw = requireRecord(value, msg('field.budgetResult'))
  const percentagesRaw = requireRecord(raw.percentages, msg('field.resultPercentages'))
  const amountsRaw = requireRecord(raw.amounts, msg('field.resultAmounts'))
  const { required, remainders } = budgetSlots(tree)
  const keys = Object.keys(percentagesRaw)
  if (
    !ballotFieldsMatch(percentagesRaw, required, remainders) ||
    Object.keys(amountsRaw).length !== keys.length || !keys.every((id) => Object.hasOwn(amountsRaw, id))
  ) throw fault('validation.resultProjectIds')
  const percentages: Record<string, number> = {}
  const amounts: Record<string, number> = {}
  for (const id of keys) {
    percentages[id] = requireFinite(percentagesRaw[id], msg('field.projectPercentage', { id }))
    amounts[id] = requireFinite(amountsRaw[id], msg('field.projectAmount', { id }))
    if (percentages[id] < 0 || percentages[id] > 100) {
      throw fault('validation.resultPercentRange')
    }
  }
  const total = Object.values(percentages).reduce((sum, value) => sum + value, 0)
  if (Math.abs(total - 100) > 0.001) throw fault('validation.resultTotal')
  return { percentages, amounts }
}

export function validateResult(value: unknown, draft: ElectionDraft): ElectionResult {
  if (value === undefined || value === null) return null
  if (draft.kind === 'rating') return validateRatingResult(value)
  if (!draft.budget) throw fault('validation.resultNoBudget')
  return validateBudgetResult(value, draft.budget)
}

export function validatePublishedElection(input: unknown): PublishedElection {
  const raw = requireRecord(input, msg('field.decision'))
  const definition = validateElectionDraft(raw.definition)
  const status = raw.status
  if (status !== 'open' && status !== 'closed') throw fault('validation.status')
  const closed_at = raw.closed_at === null || raw.closed_at === undefined ? null : requireDate(raw.closed_at, msg('field.closedAt'))
  if (status === 'closed' && !closed_at) throw fault('validation.closureTime')
  const result = validateResult(raw.result, definition)
  const votes_counted = raw.votes_counted === undefined ? 0 : requireFinite(raw.votes_counted, msg('field.ballotCount'))
  if (!Number.isInteger(votes_counted) || votes_counted < 0 || votes_counted > 1_000_000) {
    throw fault('validation.ballotCount')
  }
  if (result !== null) {
    if (status !== 'closed') throw fault('validation.closeForResult')
    if (votes_counted < 3) throw fault('validation.resultThreshold')
  }
  const n = typeof raw.public_key === 'string' ? raw.public_key.trim() : ''
  if (!/^[0-9]+$/.test(n) || n.length < 100 || n.length > 1300) {
    throw fault('validation.encryptionKey')
  }
  const revision = String(raw.revision ?? '')
  if (!REVISION_PATTERN.test(revision)) throw fault('validation.revision')
  return {
    id: requireIdentifier(raw.id, msg('field.decisionId')),
    creator: requireEmail(raw.creator, msg('field.creator')),
    definition,
    revision,
    created_at: requireDate(raw.created_at, msg('field.createdAt')),
    closed_at,
    status,
    public_key: n,
    result,
    votes_counted,
  }
}

export function validateElectionRecord(input: unknown): ElectionRecord {
  const published = validatePublishedElection(input)
  const raw = requireRecord(input, msg('field.decision'))
  let private_key: PaillierPrivateKeyData | undefined
  if (raw.private_key !== undefined && raw.private_key !== null) {
    private_key = validatePrivateKey(raw.private_key)
    if (private_key.n !== published.public_key) {
      throw fault('validation.privateKeyMismatch')
    }
  }
  return private_key ? { ...published, private_key } : published
}

export function validateBallot(input: unknown): Ballot {
  const raw = requireRecord(input, msg('field.ballot'))
  const ciphertextsRaw = requireRecord(raw.ciphertexts, msg('field.ballotCiphertexts'))
  const ciphertexts: Record<string, string> = {}
  for (const [key, value] of Object.entries(ciphertextsRaw)) {
    if (typeof value !== 'string' || !/^[0-9]+$/.test(value) || value.length > 2500) {
      throw fault('validation.ciphertext')
    }
    ciphertexts[key] = value
  }
  const publicKey = String(raw.public_key ?? '')
  if (!/^[0-9]+$/.test(publicKey)) throw fault('validation.ballotKey')
  return {
    election_id: requireIdentifier(raw.election_id, msg('field.ballotElectionId')),
    voter: requireEmail(raw.voter, msg('field.voter')),
    revision: (() => {
      const revision = String(raw.revision ?? '')
      if (!REVISION_PATTERN.test(revision)) throw fault('validation.ballotRevision')
      return revision
    })(),
    public_key: publicKey,
    submitted_at: requireDate(raw.submitted_at, msg('field.submittedAt')),
    ciphertexts,
  }
}

export function validateBackup(input: unknown): ElectionBackup {
  const raw = requireRecord(input, msg('field.backup'))
  if (raw.version !== 1) throw fault('validation.backupVersion')
  const record = validateElectionRecord(raw.record)
  if (!record.private_key) throw fault('validation.backupKey')
  return { version: 1, record }
}

export function validateCommunityBundle(input: unknown): CommunityBundle {
  const raw = requireRecord(input, msg('field.bundle'))
  if (raw.format !== 'common-ground-community' || raw.version !== 1) {
    throw fault('validation.bundleFormat')
  }
  if (!Array.isArray(raw.elections) || !Array.isArray(raw.ballots)) {
    throw fault('validation.bundleIncomplete')
  }
  if (raw.elections.length > 10_000 || raw.ballots.length > 100_000) {
    throw fault('validation.bundleTooLarge')
  }
  return {
    format: 'common-ground-community',
    version: 1,
    exported_at: requireDate(raw.exported_at, msg('field.exportedAt')),
    elections: raw.elections.map(validatePublishedElection),
    ballots: raw.ballots.map(validateBallot),
  }
}

export function validateSettings(input: unknown): AppSettings {
  const raw = requireRecord(input, msg('field.settings'))
  const settings: AppSettings = {}
  if (typeof raw.active_profile_id === 'string') settings.active_profile_id = raw.active_profile_id
  if (typeof raw.typesafe_api_key === 'string') settings.typesafe_api_key = raw.typesafe_api_key.trim()
  if (raw.typesafe_timeout_seconds !== undefined) {
    const timeout = requireFinite(raw.typesafe_timeout_seconds, msg('field.jevTimeout'))
    if (timeout < 5 || timeout > 60) throw fault('error.jevTimeoutRange')
    settings.typesafe_timeout_seconds = timeout
  }
  if (typeof raw.onboarded === 'boolean') settings.onboarded = raw.onboarded
  return settings
}
