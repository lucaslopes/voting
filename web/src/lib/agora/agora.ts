import { fault, msg } from '@/i18n/messages'
import { translate, type Locale } from '@/i18n/catalogs'
import type {
  AgoraProposal,
  AgoraSession,
  AgoraSettings,
  AgoraView,
  BudgetNode,
  Identifier,
  RoundBallot,
  RoundCritique,
  RoundMetrics,
  ScoreResult,
  SyntheticProfile,
} from '@/types'
import { randomId, validateElectionDraft } from '@/lib/validation'
import { schulze } from './social-choice'
import { agoraBranchLabels, formatAllocation } from './presentation'
import {
  PROJECTS,
  avatarProposal,
  candidatePool,
  critique,
  describe,
  evaluate,
  profiles,
  utility,
} from './synthetic'

export type JevScorer = (
  opinion: string,
  candidates: Record<string, number[]>,
  ownCritique: string | null,
) => Promise<ScoreResult>

export interface AgoraOptions {
  hasKey: boolean
  scorer?: JevScorer
}

function node(name: string, children: BudgetNode[] = []): BudgetNode {
  return { id: randomId(), name, color: null, children }
}

export function proposalBudget(point: readonly number[], locale: Locale = 'en-US'): {
  tree: BudgetNode
  allocations: Record<Identifier, number>
} {
  const children: BudgetNode[] = []
  const allocations: Record<Identifier, number> = {}
  agoraBranchLabels.forEach(([project, category, leaves], index) => {
    const leafNodes = leaves.map((name) => node(translate(locale, name)))
    const categoryNode = node(translate(locale, category), leafNodes)
    const projectNode = node(translate(locale, project), [categoryNode])
    children.push(projectNode)
    allocations[projectNode.id] = point[index]
    allocations[categoryNode.id] = 100
    leafNodes.forEach((leaf) => {
      allocations[leaf.id] = 100 / leafNodes.length
    })
  })
  return { tree: node(translate(locale, 'editor.defaultBudget'), children), allocations }
}

export function createSession(settings: AgoraSettings, options: AgoraOptions): AgoraSession {
  const seed = Number(settings.seed)
  if (!Number.isInteger(seed) || seed < 0 || seed > 1_000_000) throw fault('error.agoraSeed')
  if (!['different_priorities', 'shared_priorities', 'hard_tradeoffs'].includes(settings.scenario)) {
    throw fault('error.agoraScenario')
  }
  if (!['synthetic', 'jev'].includes(settings.mode)) throw fault('error.agoraEvaluator')
  if (!['mean', 'maximin'].includes(settings.welfare)) throw fault('error.agoraBenchmark')
  const maxRounds = Number(settings.max_rounds)
  if (!Number.isInteger(maxRounds) || maxRounds < 2 || maxRounds > 12) {
    throw fault('error.agoraRoundLimit')
  }
  if (settings.mode === 'jev' && !options.hasKey) {
    throw fault('error.agoraNeedsKey')
  }
  return {
    id: randomId(),
    settings: { ...settings, seed, max_rounds: maxRounds },
    profiles: profiles(seed, settings.scenario),
    rounds: [],
    pending: null,
    status: 'ready',
    approved: false,
    stop_reason: null,
  }
}

export function view(session: AgoraSession): AgoraView {
  const { profiles: syntheticProfiles, ...rest } = session
  return {
    ...rest,
    avatars: syntheticProfiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      opinion: profile.opinion,
    })),
    synthetic: true,
    projects: [...PROJECTS],
    disclosure:
      'All personas are synthetic. The mediator sees proposals, rankings and critiques; benchmark metrics are computed separately. Jev mode sends each synthetic opinion to TypeSafe.',
  }
}

async function scoreProfiles(
  session: AgoraSession,
  candidates: Record<string, number[]>,
  lastCritiques: RoundCritique[],
  options: AgoraOptions,
): Promise<ScoreResult[]> {
  return Promise.all(
    session.profiles.map(async (profile: SyntheticProfile) => {
      if (session.settings.mode === 'synthetic') {
        const scores: Record<string, number> = {}
        for (const [key, point] of Object.entries(candidates)) scores[key] = utility(profile, point)
        return { scores, details: {}, model: 'exact-synthetic-utility', usage: {} }
      }
      if (!options.scorer) throw fault('error.agoraNotConfigured')
      const ownCritique = lastCritiques.find((item) => item.avatar === profile.id)?.text ?? null
      return options.scorer(profile.opinion, candidates, ownCritique)
    }),
  )
}

function detach(source: AgoraSession): AgoraSession {
  return JSON.parse(JSON.stringify(source)) as AgoraSession
}

export async function nextRound(
  source: AgoraSession,
  confirmUncertain: boolean,
  options: AgoraOptions,
): Promise<AgoraSession> {
  const session = detach(source)
  if (session.status === 'finished' || session.status === 'approved') {
    throw fault('error.agoraFinished')
  }
  let pending = session.pending
  if (pending) {
    if (!confirmUncertain) return session
    pending.human_confirmed_uncertainty = true
  } else {
    const number = session.rounds.length
    const last = number ? session.rounds[number - 1] : null
    const previous = last ? last.allocation : null
    const proposals = session.profiles.map((profile) => avatarProposal(profile, previous, number))
    const candidates = candidatePool(proposals, previous, last ? last.critiques : [], number)
    const started = performance.now()
    const scored = await scoreProfiles(session, candidates, last ? last.critiques : [], options)
    const scoringSeconds = (performance.now() - started) / 1000
    const uncertain = session.profiles.flatMap((profile, index) =>
      Object.entries(scored[index].details)
        .filter(([, value]) => value.confidence < 0.35)
        .map(([candidate, value]) => ({ avatar: profile.id, candidate, confidence: value.confidence })),
    )
    pending = {
      number: number + 1,
      candidates,
      scored,
      uncertain,
      human_confirmed_uncertainty: false,
      scoring_seconds: scoringSeconds,
    }
    if (uncertain.length) {
      session.pending = pending
      session.status = 'needs_review'
      return session
    }
  }

  const candidates = pending.candidates
  const scored = pending.scored
  const election = schulze(candidates, scored.map((result) => result.scores))
  const winner = election.winner
  const allocation = candidates[winner]
  const critiques = session.profiles.map((profile) => critique(profile, allocation))
  const metrics: RoundMetrics = {
    ...evaluate(session.profiles, allocation, session.settings.welfare),
    preference_mae: 0,
  }
  const errors = session.profiles.flatMap((profile, index) =>
    Object.entries(candidates).map(
      ([key, point]) => Math.abs((scored[index].scores[key] ?? 0) - utility(profile, point)),
    ),
  )
  metrics.preference_mae = errors.reduce((sum, value) => sum + value, 0) / errors.length
  const ballots: RoundBallot[] = session.profiles.map((profile, index) => {
    const result = scored[index]
    return {
      avatar: profile.id,
      scores: result.scores,
      details: result.details,
      ranking: Object.keys(candidates).sort((a, b) => (result.scores[b] ?? 0) - (result.scores[a] ?? 0) || a.localeCompare(b)),
      model: result.model,
      usage: result.usage,
    }
  })
  const statement =
    `We propose ${describe(allocation)}. ` +
    (metrics.approval_fraction === 1
      ? 'All synthetic participants meet the declared support threshold.'
      : `Reservations remain: ${critiques
          .filter((item) => !item.satisfied)
          .map((item) => `${item.avatar}: ${item.text}`)
          .join(' ')}`)
  const round = {
    number: pending.number,
    candidates,
    uncertain: pending.uncertain,
    human_confirmed_uncertainty: pending.human_confirmed_uncertainty,
    scoring_seconds: pending.scoring_seconds,
    allocation,
    winner,
    election,
    ballots,
    critiques,
    metrics,
    statement,
  }
  session.rounds.push(round)
  const stable =
    session.rounds.length >= 3 &&
    new Set(session.rounds.slice(-3).map((item) => item.winner)).size === 1
  const finished = stable || session.rounds.length >= session.settings.max_rounds
  session.pending = null
  session.status = finished ? 'finished' : 'ready'
  session.stop_reason = stable
    ? 'Unchanged outcome for three rounds (not a proof of equilibrium)'
    : finished
      ? 'Round limit reached'
      : null
  return session
}

export function approve(source: AgoraSession, locale: Locale = 'en-US'): { proposal: AgoraProposal; session: AgoraSession } {
  const session = detach(source)
  if (!session.rounds.length || session.pending) {
    throw fault('error.agoraNeedsRound')
  }
  const point = session.rounds[session.rounds.length - 1].allocation
  const { tree, allocations } = proposalBudget(point, locale)
  const draft = validateElectionDraft({
    kind: 'budget',
    question: translate(locale, 'agora.draftQuestion'),
    budget: tree,
    description: translate(locale, 'agora.draftDescription', { allocation: formatAllocation(point, locale) }),
    lower_label: translate(locale, 'editor.defaultLow'),
    upper_label: translate(locale, 'editor.defaultHigh'),
  })
  session.approved = true
  session.status = 'approved'
  return {
    proposal: {
      draft,
      allocations,
      message: msg('agora.draftWarning'),
    },
    session,
  }
}
