/** Shared contracts for the serverless Common Ground PWA. */
import type { Message } from '@/i18n/messages'

export const SCALE = 1_000_000
export const MIN_BALLOTS = 3
export const MAX_NODES = 200
export const MAX_SIBLINGS = 50
export const MAX_DEPTH = 6
export const MAX_TEXT = 500
export const MAX_DESCRIPTION = 3000
export const MAX_JSON_BYTES = 100_000
export const MAX_BACKUP_BYTES = 200_000
export const KEY_BITS = 2048

export type ElectionKind = 'rating' | 'budget'
export type ElectionStatus = 'open' | 'closed'
export type Identifier = string

export interface BudgetNode {
  id: Identifier
  name: string
  color: string | null
  children: BudgetNode[]
}

/** Each group has its own order, with each slider expressed as a percentage of the remainder. */
export type BudgetPriorities = Record<Identifier, { id: Identifier; percent: number }[]>

export interface ElectionDraft {
  kind: ElectionKind
  question: string
  description: string
  lower_label: string
  upper_label: string
  budget: BudgetNode | null
  total_budget: number
  currency: string
}

export interface RatingResult {
  average: number
}

export interface BudgetResult {
  /** Leaf IDs are project shares. Group IDs, when present, are the unallocated shares of those groups. */
  percentages: Record<Identifier, number>
  amounts: Record<Identifier, number>
}

export type ElectionResult = RatingResult | BudgetResult | null

export interface PaillierPublicKeyData {
  n: string
  g: string
}

export interface PaillierPrivateKeyData extends PaillierPublicKeyData {
  lambda: string
  mu: string
}

export interface PublishedElection {
  id: Identifier
  creator: string
  definition: ElectionDraft
  revision: string
  created_at: string
  closed_at: string | null
  status: ElectionStatus
  public_key: string
  result: ElectionResult
  votes_counted: number
}

/** Locally stored election; the private key never leaves the owner's browser. */
export interface ElectionRecord extends PublishedElection {
  private_key?: PaillierPrivateKeyData
}

export interface Ballot {
  election_id: Identifier
  voter: string
  revision: string
  public_key: string
  submitted_at: string
  ciphertexts: Record<string, string>
}

export interface VoteInput {
  score?: number | null
  allocations?: Record<Identifier, number> | null
  priorities?: BudgetPriorities
}

export interface ElectionSummary extends Omit<PublishedElection, 'result'> {
  result: ElectionResult
  is_owner: boolean
  has_voted: boolean
  can_edit: boolean
}

export interface Profile {
  id: string
  email: string
  name: string
  created_at: string
  color: string
}

export interface AppSettings {
  active_profile_id?: string
  typesafe_api_key?: string
  typesafe_timeout_seconds?: number
  onboarded?: boolean
}

export interface ElectionBackup {
  version: 1
  record: ElectionRecord
}

export interface CommunityBundle {
  format: 'common-ground-community'
  version: 1
  exported_at: string
  elections: PublishedElection[]
  ballots: Ballot[]
}

export interface ImportPreview {
  definition: ElectionDraft
  suggested_allocations: Record<Identifier, number>
  warnings: Message[]
}

export interface VoteDraft {
  revision: string
  score: number
  priorities: BudgetPriorities
}

export interface HealthStatus {
  status: 'ok'
  app_name: string
  email: string
  sync: {
    datasites: number
    elections: number
    ballots: number
    latest_change: string | null
  }
  storage?: {
    persisted: boolean
    usage: number | null
    quota: number | null
  }
}

export interface BudgetLayoutResult {
  allocations: Record<Identifier, number>
  absolute: Record<Identifier, { percent: number; amount: number }>
  remaining?: Record<Identifier, number>
}

export type AgoraScenario = 'different_priorities' | 'shared_priorities' | 'hard_tradeoffs'
export type AgoraMode = 'synthetic' | 'jev'
export type AgoraWelfare = 'mean' | 'maximin'
export type AgoraStatus = 'ready' | 'needs_review' | 'finished' | 'approved'

export interface AgoraSettings {
  seed: number
  scenario: AgoraScenario
  mode: AgoraMode
  welfare: AgoraWelfare
  max_rounds: number
}

export interface SyntheticProfile {
  id: string
  name: string
  ideal: number[]
  compromise: number[]
  compromise_weight: number
  width: number
  compromise_width: number
  floor_project: number
  floor: number
  opinion: string
}

export interface ScoreDetail {
  score: number
  confidence: number
  probabilities: Record<string, number>
}

export interface ScoreResult {
  scores: Record<string, number>
  details: Record<string, ScoreDetail>
  model: string
  usage: Record<string, unknown>
}

export interface RoundBallot {
  avatar: string
  scores: Record<string, number>
  details: Record<string, ScoreDetail>
  ranking: string[]
  model: string
  usage: Record<string, unknown>
}

export interface RoundCritique {
  avatar: string
  project_index: number
  satisfied: boolean
  text: string
}

export interface RoundMetrics {
  utilities: Record<string, number>
  mean_utility: number
  minimum_utility: number
  approval_fraction: number
  max_regret: number
  welfare: AgoraWelfare
  achieved: number
  oracle_value: number
  oracle_allocation: number[]
  oracle_gap: number
  grid_candidates: number
  preference_mae: number
}

export interface SchulzeElection {
  winner: string
  ties: string[]
  pairwise: Record<string, Record<string, number>>
  strongest_paths: Record<string, Record<string, number>>
  tie_break: string
}

export interface AgoraPending {
  number: number
  candidates: Record<string, number[]>
  scored: ScoreResult[]
  uncertain: { avatar: string; candidate: string; confidence: number }[]
  human_confirmed_uncertainty: boolean
  scoring_seconds: number
}

export interface AgoraRound extends Omit<AgoraPending, 'scored'> {
  allocation: number[]
  winner: string
  election: SchulzeElection
  ballots: RoundBallot[]
  critiques: RoundCritique[]
  metrics: RoundMetrics
  statement: string
}

export interface AgoraSession {
  id: string
  settings: AgoraSettings
  profiles: SyntheticProfile[]
  rounds: AgoraRound[]
  pending: AgoraPending | null
  status: AgoraStatus
  approved: boolean
  stop_reason: string | null
}

export interface AgoraView extends Omit<AgoraSession, 'profiles'> {
  avatars: { id: string; name: string; opinion: string }[]
  synthetic: true
  projects: string[]
  disclosure: string
}

export interface AgoraProposal {
  draft: ElectionDraft
  allocations: Record<Identifier, number>
  message: Message
}

export interface DialogRequest {
  kind: 'new' | 'edit'
  record?: ElectionSummary
  preview?: ImportPreview
}
