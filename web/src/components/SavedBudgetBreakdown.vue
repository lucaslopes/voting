<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '@/i18n'
import type { RankedBudgetLayout } from '@/lib/ranked-budget'
import type { BudgetNode, BudgetPriorities } from '@/types'

const props = defineProps<{
  group: BudgetNode
  priorities: BudgetPriorities
  layout: RankedBudgetLayout
  currency: string
}>()
const { t, money, number } = useI18n()

const projects = computed(() => {
  const children = new Map(props.group.children.map((child) => [child.id, child]))
  return (props.priorities[props.group.id] ?? []).map(({ id }) => children.get(id)!)
})
const remainingShare = computed(() => props.layout.remaining[props.group.id] ?? 100)
const remainingAmount = computed(() => props.layout.absolute[props.group.id].amount * remainingShare.value / 100)

function percent(value: number): string {
  return number(value / 100, { style: 'percent', maximumFractionDigits: 2 })
}
</script>

<template>
  <ul class="saved-budget-breakdown">
    <li v-for="project in projects" :key="project.id" class="saved-budget-entry">
      <div class="saved-budget-row">
        <span>{{ project.name }}</span>
        <span class="saved-budget-value">
          <strong>{{ money(layout.absolute[project.id].amount, currency) }}</strong>
          <span>{{ percent(layout.allocations[project.id]) }}</span>
        </span>
      </div>
      <details v-if="project.children.length">
        <summary>{{ t('workspace.savedSubprojects', { project: project.name }) }}</summary>
        <SavedBudgetBreakdown :group="project" :priorities="priorities" :layout="layout" :currency="currency" />
      </details>
    </li>
    <li class="saved-budget-row saved-budget-remainder">
      <span>{{ t('budget.unallocated') }}</span>
      <span class="saved-budget-value">
        <strong>{{ money(remainingAmount, currency) }}</strong>
        <span>{{ percent(remainingShare) }}</span>
      </span>
    </li>
  </ul>
</template>
