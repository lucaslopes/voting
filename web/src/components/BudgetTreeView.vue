<script setup lang="ts">
import { useI18n } from '@/i18n'
import type { BudgetNode, Identifier } from '@/types'

defineOptions({ name: 'BudgetTreeView' })

const { t, money, share } = useI18n()

defineProps<{
  node: BudgetNode
  absolute: Record<Identifier, { percent: number; amount: number }>
  currency: string
  remainderFor: (group: BudgetNode) => string
  depth?: number
}>()

const emit = defineEmits<{ open: [Identifier] }>()

const palette = ['#527b64', '#cfab60', '#788bc0', '#b67a85', '#67a8a3', '#af93bd', '#a4ad63', '#d39364']
</script>

<template>
  <li>
    <div class="budget-tree-item">
      <span
        class="budget-tree-swatch"
        :style="{ backgroundColor: node.color || palette[(depth ?? 0) % palette.length] }"
      />
      <strong>{{ node.name }}</strong>
      <span>
        {{ share(absolute[node.id]?.percent ?? 0, 1) }} ·
        {{ money(absolute[node.id]?.amount ?? 0, currency) }}
      </span>
      <button v-if="node.children.length" type="button" @click="emit('open', node.id)">{{ t('budget.open') }}</button>
    </div>
    <ul v-if="node.children.length || !depth">
      <BudgetTreeView
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :absolute="absolute"
        :currency="currency"
        :remainder-for="remainderFor"
        :depth="(depth ?? 0) + 1"
        @open="emit('open', $event)"
      />
      <li class="budget-remainder">
        <span class="remainder-swatch" aria-hidden="true" />
        <span>{{ t('budget.unallocated') }}</span>
        <strong>{{ remainderFor(node) }}</strong>
      </li>
    </ul>
  </li>
</template>
