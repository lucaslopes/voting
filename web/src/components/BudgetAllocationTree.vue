<script setup lang="ts">
import { useI18n } from '@/i18n'
import type { BudgetNode } from '@/types'
import BudgetProjectRows, { type ProjectRow } from './BudgetProjectRows.vue'

defineProps<{ node: BudgetNode; rowsFor: (group: BudgetNode) => ProjectRow[]; currency: string; describedBy: string; customizable?: boolean;
  remainderFor: (group: BudgetNode) => string }>()
const emit = defineEmits<{ open: [id: string]; slider: [group: string, id: string, value: number]; move: [group: string, id: string, to: number]; remove: [id: string] }>()
const { t } = useI18n()
</script>

<template>
  <section class="editable-budget-group" :aria-label="t('budget.groupPriorities', { group: node.name })">
    <h3>{{ node.name }}</h3>
    <BudgetProjectRows :rows="rowsFor(node)" :currency="currency" :described-by="describedBy" :customizable="customizable"
      @open="emit('open', $event)" @slider="(id, value) => emit('slider', node.id, id, value)"
      @move="(id, to) => emit('move', node.id, id, to)" @remove="emit('remove', $event)">
      <template #children="{ node: child }">
        <BudgetAllocationTree v-if="child.children.length" :node="child" :rows-for="rowsFor" :currency="currency"
          :described-by="describedBy" :customizable="customizable" :remainder-for="remainderFor"
          @open="emit('open', $event)" @slider="(group, id, value) => emit('slider', group, id, value)"
          @move="(group, id, to) => emit('move', group, id, to)" @remove="emit('remove', $event)" />
      </template>
    </BudgetProjectRows>
    <div class="budget-remainder">
      <span class="remainder-swatch" aria-hidden="true" />
      <span>{{ t('budget.unallocated') }}</span>
      <strong>{{ remainderFor(node) }}</strong>
    </div>
  </section>
</template>
