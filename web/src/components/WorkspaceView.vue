<script setup lang="ts">
import { useI18n } from '@/i18n'
import { computed, nextTick, watch } from 'vue'
import { storeToRefs } from 'pinia'

import { profileInitials } from '@/lib/profiles'
import { demoBudgetCurrency, demoBudgetTotal, demoDecisions, localizedDemoBudget, type DemoBallots } from '@/lib/demo'
import { rankedBudgetLayout } from '@/lib/ranked-budget'
import { routeHref, type PracticeKind } from '@/lib/routes'
import { useAppStore } from '@/stores/app'
import ElectionCard from './ElectionCard.vue'
import SavedBudgetBreakdown from './SavedBudgetBreakdown.vue'

const { t, number } = useI18n()
const props = defineProps<{ demoBallots: DemoBallots; linkedPractice: PracticeKind | null; linkedElection: string | null }>()

defineEmits<{ 'new-decision': []; 'import-file': ['bundle' | 'definition' | 'backup']; profiles: [] }>()

const store = useAppStore()
const { activeProfile, elections, fatalError, filter, filteredElections, initializing, ready } = storeToRefs(store)
const practiceVotes = computed(() => Object.values(demoDecisions).filter(({ kind }) => props.demoBallots[kind] !== null))
const savedBudget = computed(() => {
  const priorities = props.demoBallots.budget
  if (!priorities) return null
  const tree = localizedDemoBudget(t, props.demoBallots.budgetTree)
  return { tree, priorities, layout: rankedBudgetLayout(tree, priorities, demoBudgetTotal) }
})
const voted = computed(() => elections.value.filter((election) => election.has_voted))
const hasLinkedPractice = computed(() => props.linkedPractice !== null && props.demoBallots[props.linkedPractice] !== null)

watch([() => props.linkedPractice, hasLinkedPractice], async ([kind, found]) => {
  if (!kind || !found) return
  await nextTick()
  const link = document.getElementById(`practice-vote-${kind}`)
  link?.focus({ preventScroll: true })
  link?.scrollIntoView?.({ block: 'nearest' })
}, { immediate: true, flush: 'post' })

watch([() => props.linkedElection, ready], async ([id, loaded]) => {
  if (!id || !loaded) return
  const record = elections.value.find((election) => election.id === id)
  if (!record) return
  if (filter.value !== 'all' && filter.value !== record.definition.kind) store.setFilter('all')
  await nextTick()
  const card = document.getElementById(`vote-${id}`)
  if (card && !card.contains(document.activeElement)) {
    card.scrollIntoView?.({ block: 'start' })
    card.focus({ preventScroll: true })
  }
}, { immediate: true })

async function openVote(id: string): Promise<void> {
  store.setFilter('all')
  await nextTick()
  const card = document.getElementById(`vote-${id}`)
  card?.scrollIntoView({ block: 'start' })
  card?.focus({ preventScroll: true })
}
</script>

<template>
  <section class="workspace" aria-labelledby="workspace-title">
    <div class="workspace-heading">
      <div>
        <h1 id="workspace-title" tabindex="-1">{{ t('nav.workspace') }}</h1>
        <p>{{ t('workspace.intro') }}</p>
      </div>
      <button v-if="ready" type="button" class="identity" @click="$emit('profiles')">
        <span v-if="activeProfile" class="avatar small-avatar" :style="{ backgroundColor: activeProfile.color }" aria-hidden="true">
          {{ profileInitials(activeProfile) }}
        </span>
        {{ activeProfile?.name ?? t('workspace.profile') }}
      </button>
    </div>

    <section v-if="practiceVotes.length || voted.length" class="vote-history" aria-labelledby="vote-history-title">
      <h2 id="vote-history-title">{{ t('workspace.votedHeading') }}</h2>
      <template v-if="practiceVotes.length">
        <h3>{{ t('workspace.practiceHeading') }}</h3>
        <ul class="vote-history-list">
          <li v-for="decision in practiceVotes" :key="decision.kind" class="saved-practice-card"
            :class="{ 'linked-vote': linkedPractice === decision.kind }">
            <a :id="`practice-vote-${decision.kind}`" :href="decision.href" class="vote-history-item"
              :aria-label="t('workspace.openSavedPractice', { question: t(decision.title) })">
              <span><small>{{ t(decision.type) }}</small><strong>{{ t(decision.title) }}</strong></span>
              <span aria-hidden="true" class="saved-practice-open">{{ t('workspace.openSaved') }} →</span>
            </a>
            <p v-if="decision.kind === 'rating' && demoBallots.rating !== null" class="saved-rating">
              {{ t('workspace.savedRating', { score: number(demoBallots.rating), max: number(100) }) }}
            </p>
            <div v-else-if="decision.kind === 'budget' && savedBudget" class="saved-practice-budget">
              <p>{{ t('workspace.savedAllocation') }}</p>
              <SavedBudgetBreakdown :group="savedBudget.tree" :priorities="savedBudget.priorities" :layout="savedBudget.layout"
                :currency="demoBudgetCurrency" />
            </div>
          </li>
        </ul>
      </template>
      <template v-if="voted.length">
        <h3>{{ t('workspace.communityHeading') }}</h3>
        <ul class="vote-history-list">
          <li v-for="record in voted" :key="record.id">
            <button type="button" class="vote-history-item" @click="openVote(record.id)">
              <span>
                <small>{{ t(record.definition.kind === 'budget' ? 'common.kindBudget' : 'common.kindRating') }} · {{ t(record.status === 'open' ? 'common.statusOpen' : 'common.statusClosed') }}</small>
                <strong>{{ record.definition.question }}</strong>
              </span>
              <span aria-hidden="true">→</span>
            </button>
          </li>
        </ul>
      </template>
    </section>

    <template v-if="ready && !fatalError">
      <div class="workspace-actions">
        <button type="button" class="primary" @click="$emit('new-decision')">{{ t('workspace.create') }}</button>
        <button type="button" @click="$emit('import-file', 'bundle')">{{ t('workspace.import') }}</button>
        <details class="workspace-tools">
          <summary>{{ t('workspace.more') }}</summary>
          <div>
            <button type="button" @click="store.setDialog('sync')">{{ t('workspace.shareManage') }}</button>
            <button type="button" @click="$emit('import-file', 'definition')">{{ t('workspace.importDraft') }}</button>
            <button type="button" @click="$emit('import-file', 'backup')">{{ t('workspace.restore') }}</button>
          </div>
        </details>
      </div>
    </template>

    <p v-if="initializing || (!ready && !fatalError)" class="loading" role="status">{{ t('workspace.opening') }}</p>
    <template v-else-if="!fatalError">
      <div v-if="!elections.length && !practiceVotes.length" class="empty workspace-empty">
        <h2>{{ t('workspace.empty') }}</h2>
        <p>{{ t('workspace.tryFirst') }} <a :href="routeHref('home')">{{ t('workspace.tryLink') }}</a>.</p>
      </div>
      <template v-if="elections.length">
        <nav class="workspace-filters" :aria-label="t('workspace.filter')">
          <button type="button" :aria-pressed="filter === 'all'" @click="store.setFilter('all')">{{ t('workspace.filterAll') }}</button>
          <button type="button" :aria-pressed="filter === 'rating'" @click="store.setFilter('rating')">{{ t('workspace.filterRating') }}</button>
          <button type="button" :aria-pressed="filter === 'budget'" @click="store.setFilter('budget')">{{ t('workspace.filterBudget') }}</button>
        </nav>
        <section id="elections" :aria-label="t('workspace.list')">
          <ElectionCard v-for="record in filteredElections" :key="record.id" :record="record" />
          <p v-if="!filteredElections.length" class="empty">{{ t('workspace.noMatching') }}</p>
        </section>
      </template>
    </template>
  </section>
</template>
