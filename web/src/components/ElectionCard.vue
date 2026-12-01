<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, type Message } from '@/i18n/messages'
import { computed, ref, watchEffect } from 'vue'

import type { BudgetPriorities, ElectionSummary } from '@/types'
import { useAppStore } from '@/stores/app'
import BudgetExplorer from './BudgetExplorer.vue'
import ElectionResults from './ElectionResults.vue'

const { t, text, number, money } = useI18n()

const props = defineProps<{ record: ElectionSummary }>()
const store = useAppStore()
const submitting = ref(false)
const exporting = ref(false)
const voteError = ref<Message | null>(null)

watchEffect(() => {
  store.ensureVoteDraft(props.record)
})

const draft = computed(() => store.voteDrafts[props.record.id])
const isBudget = computed(() => props.record.definition.kind === 'budget')
const isOwner = computed(() => props.record.is_owner)

function report(error: unknown): void {
  store.showNotice(errorDetail(error, 'error.action'), true)
}

async function submit(): Promise<void> {
  submitting.value = true
  voteError.value = null
  try {
    await store.vote(props.record)
  } catch (error) {
    voteError.value = errorDetail(error, 'error.saveVote')
  } finally {
    submitting.value = false
  }
}

async function share(): Promise<void> {
  exporting.value = true
  try {
    await store.shareElection(props.record)
  } catch (error) {
    report(error)
  } finally {
    exporting.value = false
  }
}

async function backup(): Promise<void> {
  exporting.value = true
  try {
    await store.downloadBackup(props.record)
  } catch (error) {
    report(error)
  } finally {
    exporting.value = false
  }
}

function setScore(event: Event): void {
  store.setScore(props.record, Number((event.target as HTMLInputElement).value))
}

function setPriorities(next: BudgetPriorities): void {
  store.setPriorities(props.record, next)
}
</script>

<template>
  <article :id="`vote-${record.id}`" tabindex="-1" class="card" :class="{ 'budget-card': isBudget }">
    <div class="meta">
      <span class="badge">{{ t(isBudget ? 'common.kindBudget' : 'common.kindRating') }}</span>
      <span :class="record.status === 'open' ? 'open' : 'closed'">
        {{ t(record.status === 'open' ? 'common.statusOpen' : 'common.statusClosed') }}
      </span>
    </div>
    <h2>{{ record.definition.question }}</h2>
    <p v-if="record.definition.description" class="description">{{ record.definition.description }}</p>
    <p class="owner">
      {{ t('vote.organizer', { name: record.creator }) }}<template v-if="isOwner"> · {{ t('vote.you') }}</template>
    </p>

    <ElectionResults v-if="record.status === 'closed'" :record="record" />

    <div v-else class="vote-section">
      <p class="status">
        {{ t('vote.localCount', { count: record.votes_counted }) }}
      </p>
      <template v-if="draft">
        <template v-if="!isBudget">
          <output class="score">{{ number(draft.score) }}</output>
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            :value="draft.score"
            :aria-label="t('vote.yourRating', { question: record.definition.question })"
            @input="setScore"
          />
          <div class="labels">
            <span>{{ record.definition.lower_label }}</span>
            <span>{{ record.definition.upper_label }}</span>
          </div>
        </template>
        <template v-else-if="record.definition.budget">
          <p class="status">
            {{ t('vote.amount', { amount: money(record.definition.total_budget, record.definition.currency) }) }}
          </p>
          <BudgetExplorer
            :address="record.id"
            :key="record.revision"
            :tree="record.definition.budget"
            :total="record.definition.total_budget"
            :currency="record.definition.currency"
            :model-value="draft.priorities"
            @update:model-value="setPriorities"
          />
        </template>
      </template>

      <button type="button" class="primary" :disabled="submitting || store.busy" @click="submit">
        {{ t(submitting ? 'vote.saving' : record.has_voted ? 'vote.replace' : 'vote.submit') }}
      </button>
      <p v-if="voteError" class="error" role="alert">{{ text(voteError) }}</p>
      <p v-else-if="record.has_voted" class="success-text" role="status">{{ t('vote.saved') }}</p>
      <div v-if="record.has_voted && !isOwner" class="card-share">
        <p>{{ t('vote.sendBack') }}</p>
        <button type="button" :disabled="exporting" @click="share">{{ t('vote.share') }}</button>
      </div>
    </div>

    <details class="card-actions-menu">
      <summary>{{ t('vote.options') }}</summary>
      <div class="card-actions">
        <template v-if="isOwner && record.status === 'open'">
          <button v-if="record.can_edit" type="button" @click="store.openEditor({ kind: 'edit', record })">{{ t('vote.edit') }}</button>
          <button type="button" @click="store.requestClose(record)">{{ t('vote.close') }}</button>
        </template>
        <button v-if="isOwner" type="button" :disabled="exporting" @click="backup">{{ t('vote.backup') }}</button>
        <button type="button" @click="store.exportElection(record)">{{ t('vote.exportProposal') }}</button>
        <button v-if="isOwner || !record.has_voted || record.status === 'closed'" type="button" :disabled="exporting" @click="share">{{ t('vote.share') }}</button>
      </div>
    </details>
  </article>
</template>
