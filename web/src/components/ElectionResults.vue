<script setup lang="ts">
import { useI18n } from '@/i18n'
import type { ElectionSummary } from '@/types'
import BudgetExplorer from './BudgetExplorer.vue'

const { t, number } = useI18n()

const props = defineProps<{ record: ElectionSummary }>()
</script>

<template>
  <div class="vote-section">
    <p class="status">
      {{ t('vote.recordedCount', { count: record.votes_counted }) }}
      <template v-if="record.has_voted"> · {{ t('vote.savedShort') }}</template>
    </p>
    <p v-if="record.result === null && record.status === 'closed'" class="status warning-text">
      {{ t('vote.noResultTooFew') }}
    </p>
    <template v-else-if="record.result">
      <template v-if="record.definition.kind === 'rating'">
        <span class="score">{{ number((record.result as { average: number }).average, { maximumFractionDigits: 1 }) }} / {{ number(100) }}</span>
        <div class="labels">
          <span>{{ record.definition.lower_label }}</span>
          <span>{{ record.definition.upper_label }}</span>
        </div>
      </template>
      <BudgetExplorer
        v-else-if="record.definition.budget"
        :address="record.id"
        :tree="record.definition.budget"
        :total="record.definition.total_budget"
        :currency="record.definition.currency"
        :result-percentages="(record.result as { percentages: Record<string, number> }).percentages"
        read-only
      />
    </template>
    <p v-else class="status">{{ t('vote.noResultYet') }}</p>
  </div>
</template>
