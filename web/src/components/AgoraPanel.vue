<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, type Message } from '@/i18n/messages'
import { computed, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'

import type { AgoraMode, AgoraScenario, AgoraWelfare } from '@/types'
import { useAppStore } from '@/stores/app'
import { proposalBudget } from '@/lib/agora/agora'
import { formatAllocation, formatCritique, formatOpinion } from '@/lib/agora/presentation'
import BudgetExplorer from './BudgetExplorer.vue'
import ThemedSelect from './ThemedSelect.vue'

const { t, text, locale, percent, decimal } = useI18n()

const emit = defineEmits<{ 'request-approval': [] }>()
const store = useAppStore()
const { agoraSession, agoraBusy, agoraRunning, agoraError, agoraNotice, jevConfigured } = storeToRefs(store)

const seed = ref(7)
const scenario = ref<AgoraScenario>('different_priorities')
const mode = ref<AgoraMode>('synthetic')
const welfare = ref<AgoraWelfare>('mean')
const rounds = ref(8)
const selectedRound = ref<number | null>(null)
const localError = ref<Message | null>(null)
const starting = ref(false)

const session = computed(() => agoraSession.value)
const roundIndex = computed(() =>
  session.value && session.value.rounds.length
    ? selectedRound.value ?? session.value.rounds.length - 1
    : -1,
)
const round = computed(() => (session.value && roundIndex.value >= 0 ? session.value.rounds[roundIndex.value] : null))
const proposal = computed(() => (round.value ? proposalBudget(round.value.allocation, locale.value) : null))
const firstRound = computed(() => session.value?.rounds[0] ?? null)
const benchmarks = computed(() => {
  if (!round.value) return null
  const metrics = round.value.metrics
  const first = firstRound.value?.metrics
  return {
    difference: first ? (metrics.mean_utility - first.mean_utility) * 100 : 0,
    oracle: formatAllocation(metrics.oracle_allocation, locale.value),
  }
})
const usage = computed(() => {
  if (!round.value) return { input: 0, output: 0 }
  return round.value.ballots.reduce(
    (sum, ballot) => ({
      input: sum.input + (Number(ballot.usage?.input_tokens) || 0),
      output: sum.output + (Number(ballot.usage?.output_tokens) || 0),
    }),
    { input: 0, output: 0 },
  )
})
const jevStatus = computed(() =>
  t(jevConfigured.value ? 'agora.liveConfigured' : 'agora.liveNeedsKey'),
)

watch(
  () => session.value?.id,
  () => {
    if (!session.value) return
    seed.value = session.value.settings.seed
    scenario.value = session.value.settings.scenario
    mode.value = session.value.settings.mode
    welfare.value = session.value.settings.welfare
    rounds.value = session.value.settings.max_rounds
    selectedRound.value = null
  },
  { immediate: true },
)

function report(error: unknown): void {
  localError.value = errorDetail(error, 'error.startAgora')
}

async function start(): Promise<void> {
  if (starting.value || agoraBusy.value || agoraRunning.value) return
  starting.value = true
  localError.value = null
  selectedRound.value = null
  try {
    await store.startAgora({
      seed: Number(seed.value),
      scenario: scenario.value,
      mode: mode.value,
      welfare: welfare.value,
      max_rounds: Number(rounds.value),
    })
    await next()
  } catch (error) {
    report(error)
  } finally {
    starting.value = false
  }
}

async function next(confirmUncertain = false): Promise<void> {
  selectedRound.value = null
  await store.nextAgora(confirmUncertain)
}

async function run(): Promise<void> {
  selectedRound.value = null
  await store.runAgora()
}

function selectRound(index: number): void {
  selectedRound.value = index
}

function avatarName(id: string): string {
  return session.value?.profiles.find((avatar) => avatar.id === id)?.name ?? id
}
</script>

<template>
  <section class="agora-section" :aria-label="t('agora.section')">
    <div class="agora-intro">
      <div class="mediator-avatar" aria-hidden="true">✺</div>
      <div>
        <h2>{{ t('agora.heading') }}</h2>
        <p>{{ t('agora.intro') }}</p>
      </div>
    </div>

    <div class="agora-controls">
      <button type="button" :class="{ primary: !session }" :disabled="starting || agoraBusy || agoraRunning" @click="start">
        {{ t(starting ? 'agora.starting' : session ? 'agora.new' : 'agora.start') }}
      </button>
      <button
        v-if="session?.status === 'ready'"
        type="button"
        class="primary"
        :disabled="starting || agoraBusy || agoraRunning"
        @click="next(false)"
      >
        {{ t('agora.next') }}
      </button>
      <button
        v-if="session?.status === 'ready'"
        type="button"
        :disabled="starting || (!agoraRunning && agoraBusy)"
        @click="run"
      >
        {{ t(agoraRunning ? 'agora.pause' : 'agora.run') }}
      </button>
      <button
        v-if="session?.rounds.length && !session.pending"
        type="button"
        :disabled="starting || agoraBusy || agoraRunning"
        @click="emit('request-approval')"
      >
        {{ t('agora.useDraft') }}
      </button>
    </div>
    <p v-if="starting || agoraBusy" class="agora-progress" role="status">
      {{ t(starting ? 'agora.preparing' : 'agora.working') }}
    </p>
    <p v-else-if="localError" class="error" role="alert">{{ text(localError) }}</p>
    <p v-else-if="agoraError" class="error" role="alert">{{ text(agoraError) }}</p>
    <p v-else-if="agoraNotice" class="status" role="status">{{ text(agoraNotice) }}</p>

    <details class="agora-options">
      <summary>{{ t('agora.settings') }}</summary>
      <fieldset class="agora-settings" :disabled="starting || agoraBusy || agoraRunning">
        <ThemedSelect v-model="scenario" show-label :label="t('agora.community')" :disabled="starting || agoraBusy || agoraRunning"
          :options="[{ value: 'different_priorities', label: t('agora.different') }, { value: 'shared_priorities', label: t('agora.shared') }, { value: 'hard_tradeoffs', label: t('agora.tradeoffs') }]" />
        <ThemedSelect v-model="mode" show-label :label="t('agora.evaluator')" :disabled="starting || agoraBusy || agoraRunning"
          :options="[{ value: 'synthetic', label: t('agora.synthetic') }, { value: 'jev', label: t('agora.liveMode') }]" />
        <ThemedSelect v-model="welfare" show-label :label="t('agora.comparison')" :disabled="starting || agoraBusy || agoraRunning"
          :options="[{ value: 'mean', label: t('agora.mean') }, { value: 'maximin', label: t('agora.least') }]" />
        <label>
          {{ t('agora.seed') }}
          <input v-model.number="seed" type="number" min="0" max="1000000" step="1" />
        </label>
        <label>
          {{ t('agora.roundLimit') }}
          <input v-model.number="rounds" type="number" min="2" max="12" step="1" />
        </label>
      </fieldset>
      <p v-if="mode === 'jev'" class="status">{{ jevStatus }}</p>
      <button v-if="mode === 'jev'" type="button" class="small" @click="store.setDialog('jev')">{{ t('agora.configure') }}</button>
    </details>

    <div v-if="session" class="agora-body" :aria-busy="starting || agoraBusy">
        <div class="agora-badges">
          <span class="badge">{{ t(session.settings.mode === 'jev' ? 'agora.liveMode' : 'agora.synthetic') }}</span>
          <span class="status">{{ t('agora.roundLimitStatus', { count: session.settings.max_rounds }) }}</span>
        </div>

        <details class="agora-options">
          <summary>{{ t('agora.who') }}</summary>
          <div class="avatar-row">
            <details v-for="avatar in session.profiles" :key="avatar.id" class="avatar-card">
              <summary>
                <span class="avatar-icon">{{ avatar.name[0] }}</span>
                <strong>{{ avatar.name }}</strong>
              </summary>
              <p>{{ formatOpinion(avatar, locale) }}</p>
            </details>
          </div>
        </details>

        <aside v-if="session.pending" class="review-panel">
          <h3>{{ t('agora.review') }}</h3>
          <p>
            {{ t('agora.reviewCount', { count: session.pending.uncertain.length, threshold: decimal(0.35, 2) }) }}
          </p>
          <ul>
            <li v-for="item in session.pending.uncertain.slice(0, 8)" :key="`${item.avatar}-${item.candidate}`">
              {{ avatarName(item.avatar) }} · {{ item.candidate }} · {{ t('agora.confidence', { value: decimal(item.confidence, 2) }) }}
            </li>
          </ul>
          <button type="button" :disabled="agoraBusy" @click="next(true)">
            {{ t('agora.continue') }}
          </button>
          <details class="round-audit">
            <summary>{{ t('agora.viewEstimates') }}</summary>
            <pre>{{ JSON.stringify({ candidates: session.pending.candidates, avatar_estimates: session.pending.scored }, null, 2) }}</pre>
          </details>
        </aside>

        <p v-if="!session.rounds.length && !starting && !agoraBusy && !session.pending && !agoraError" class="agora-empty">
          {{ t('agora.empty') }}
        </p>

        <template v-if="session.rounds.length">
          <div class="round-history">
            <button
              v-for="(item, index) in session.rounds"
              :key="item.number"
              type="button"
              :aria-pressed="index === roundIndex"
              @click="selectRound(index)"
            >
              {{ t('agora.round', { number: item.number }) }}
            </button>
          </div>

          <template v-if="round && proposal">
            <div class="agora-round">
              <div class="agora-proposal">
                <h3>{{ t('agora.roundBudget', { number: round.number }) }}</h3>
                <BudgetExplorer
                  :key="round.number"
                  :tree="proposal.tree"
                  :total="100000"
                  :currency="'USD'"
                  :fixed-allocations="proposal.allocations"
                  read-only
                  compact
                />
              </div>

              <div class="agora-metrics">
                <div class="metric-tile">
                  <small>{{ t('agora.mean') }}</small><strong>{{ percent(round.metrics.mean_utility) }}</strong>
                </div>
                <div class="metric-tile">
                  <small>{{ t('agora.minimum') }}</small><strong>{{ percent(round.metrics.minimum_utility) }}</strong>
                </div>
                <div class="metric-tile">
                  <small>{{ t('agora.approval') }}</small><strong>{{ percent(round.metrics.approval_fraction) }}</strong>
                </div>
              </div>
            </div>

            <details class="round-audit">
              <summary>{{ t('agora.critiques') }}</summary>
              <div class="critique-grid">
                <div v-for="critique in round.critiques" :key="critique.avatar" class="critique"
                  :class="{ supported: critique.satisfied, dissent: !critique.satisfied }">
                  <strong>{{ avatarName(critique.avatar) }}</strong>
                  <p>{{ formatCritique(critique, locale) }}</p>
                </div>
              </div>
            </details>

            <details class="round-audit">
              <summary>{{ t('agora.audit') }}</summary>
              <p>{{ t('agora.statement', { allocation: formatAllocation(round.allocation, locale) }) }}
                {{ t(round.metrics.approval_fraction === 1 ? 'agora.allSupport' : 'agora.reservations') }}
              </p>
              <p>
                {{ t('agora.comparisonDelta', { delta: decimal(benchmarks?.difference ?? 0, 1) }) }}
                {{ t('agora.gridBest', {
                  count: round.metrics.grid_candidates,
                  allocation: benchmarks?.oracle ?? '',
                  score: percent(round.metrics.oracle_value),
                }) }}
              </p>
              <p>
                {{ t('agora.gridMetrics', {
                  gap: percent(round.metrics.oracle_gap), error: percent(round.metrics.preference_mae),
                  regret: percent(round.metrics.max_regret),
                }) }}
              </p>
              <p>
                {{ t('agora.auditUsage', {
                  evaluations: t('agora.evaluations', { count: round.ballots.length }),
                  proposals: t('agora.proposals', { count: Object.keys(round.candidates).length }),
                  input: usage.input, output: usage.output,
                }) }}<template v-if="round.scoring_seconds !== undefined">
                  · {{ t('agora.duration', { seconds: decimal(round.scoring_seconds, 2) }) }}</template>.
              </p>
              <table>
                <thead>
                  <tr><th>{{ t('agora.participant') }}</th><th>{{ t('agora.ranking') }}</th><th>{{ t('agora.evaluatorColumn') }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="ballot in round.ballots" :key="ballot.avatar">
                    <td>{{ avatarName(ballot.avatar) }}</td>
                    <td>{{ ballot.ranking.join(' → ') }}</td>
                    <td>{{ ballot.model === 'exact-synthetic-utility' ? t('agora.syntheticModel') : ballot.model }}</td>
                  </tr>
                </tbody>
              </table>
              <p>
                {{ t('agora.schulze') }} · {{ t('agora.tied', { count: round.election.ties.length }) }}.
                {{ t('agora.tieBreak') }}
              </p>
              <pre>{{
                JSON.stringify(
                  {
                    pairwise: round.election.pairwise,
                    strongest_paths: round.election.strongest_paths,
                    uncertainty: round.uncertain,
                    human_confirmed_uncertainty: round.human_confirmed_uncertainty,
                    ballots: round.ballots,
                  },
                  null,
                  2,
                )
              }}</pre>
            </details>
          </template>
        </template>

        <p v-if="session.stop_reason" class="status">
          {{ t('agora.finished') }}
        </p>
        <p v-if="session.approved" class="status">
          {{ t('agora.approved') }}
        </p>
    </div>
  </section>
</template>
