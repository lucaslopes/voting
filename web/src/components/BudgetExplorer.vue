<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useI18n } from '@/i18n'
import { errorDetail } from '@/i18n/messages'
import { useBudgetNavigation } from '@/composables/useBudgetNavigation'
import { budgetColor, countNodes, layout, resultLayout } from '@/lib/budget'
import { prioritiesFromAllocations, rankedBudgetLayout, type RankedBudgetLayout } from '@/lib/ranked-budget'
import type { BudgetNode, BudgetPriorities, Identifier } from '@/types'
import { MAX_DEPTH, MAX_NODES, MAX_SIBLINGS } from '@/types'
import BudgetBreadcrumbs from './BudgetBreadcrumbs.vue'
import BudgetDonut, { type BudgetSlice } from './BudgetDonut.vue'
import BudgetTreeView from './BudgetTreeView.vue'
import BudgetProjectRows, { type ProjectRow } from './BudgetProjectRows.vue'
import BudgetAllocationTree from './BudgetAllocationTree.vue'
import BudgetLevelPane from './BudgetLevelPane.vue'

const props = defineProps<{
  tree: BudgetNode
  total: number
  currency: string
  modelValue?: BudgetPriorities
  readOnly?: boolean
  resultPercentages?: Record<Identifier, number> | null
  fixedAllocations?: Record<Identifier, number>
  compact?: boolean
  address?: string
  customizable?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [BudgetPriorities]; 'add-slice': [group: string, name: string]; 'remove-slice': [id: string] }>()
const { t, text, money, number } = useI18n()
const { current, trail, goTo } = useBudgetNavigation(() => props.tree, () => props.address)
const view = ref<'pie' | 'tree'>('pie')
const direction = ref<'in' | 'out'>('in')
const groupHeading = ref<HTMLElement | null>(null)
const instructions = useId()
const sliceName = ref('')
const canAdd = computed(() => props.customizable && trail.value.length - 1 < MAX_DEPTH &&
  current.value.children.length < MAX_SIBLINGS && countNodes(props.tree) < MAX_NODES)

const priorities = computed(() => props.modelValue ?? prioritiesFromAllocations(props.tree))
const projection = computed(() => {
  try {
    const values = props.resultPercentages
      ? resultLayout({ tree: props.tree, percentages: props.resultPercentages, total: props.total })
      : props.readOnly
        ? layout({ tree: props.tree, total: props.total, allocations: props.fixedAllocations })
        : rankedBudgetLayout(props.tree, priorities.value, props.total)
    return { values, error: null }
  } catch (problem) {
    return { values: null, error: errorDetail(problem, 'error.invalidAllocation') }
  }
})
const values = computed(() => projection.value.values)
const amount = computed(() => values.value?.absolute[current.value.id]?.amount ?? 0)
const percentage = computed(() => values.value?.absolute[current.value.id]?.percent ?? 0)
function remaining(group: BudgetNode): number {
  return values.value?.remaining?.[group.id] ?? (!group.children.length && (props.address === 'demo' || group.id === props.tree.id) ? 100 : 0)
}
const relativeRemainder = computed(() => remaining(current.value))

function remainderFor(group: BudgetNode): string {
  const share = remaining(group)
  const total = values.value?.absolute[group.id]?.amount ?? 0
  return `${money(total * share / 100, props.currency)} · ${percent(share)}`
}
function rowsFor(group: BudgetNode): ProjectRow[] {
  const children = group.children
  const order = props.readOnly ? children.map(({ id }) => ({ id, percent: 0 })) : (priorities.value[group.id] ?? [])
  const byId = new Map(children.map((child, index) => [child.id, { child, color: budgetColor(child, index) }]))
  return order.flatMap((entry) => {
    const item = byId.get(entry.id)
    if (!item) return []
    const ranked = props.readOnly ? null : values.value as RankedBudgetLayout | null
    return [{ ...item, ...entry, effective: values.value?.allocations[entry.id] ?? 0,
      amount: values.value?.absolute[entry.id]?.amount ?? 0, available: ranked?.available[entry.id] ?? 0 }]
  })
}
const rows = computed(() => rowsFor(current.value))
const showsRemainder = computed(() => rows.value.length > 0 || props.address === 'demo' || current.value.id === props.tree.id)
const slices = computed<BudgetSlice[]>(() => {
  const result = rows.value.map(({ child, color, effective }) => ({
    id: child.id, label: child.name, percent: effective, color, interactive: true,
  }))
  if (!showsRemainder.value) result.push({ id: current.value.id, label: current.value.name, percent: 100, color: budgetColor(current.value, 0), interactive: false })
  result.push({ id: `${current.value.id}-remainder`, label: t('budget.unallocated'), percent: relativeRemainder.value, color: '#cdd5c6', interactive: false })
  return result
})

function percent(value: number): string {
  return number(value / 100, { style: 'percent', maximumFractionDigits: 2 })
}

async function open(id: string): Promise<void> {
  goTo(id)
  view.value = 'pie'
  await nextTick()
  groupHeading.value?.focus({ preventScroll: true })
}

watch(() => ({ id: current.value.id, depth: trail.value.length }), (level, previous) => {
  if (level.id === previous.id) return
  direction.value = level.depth < previous.depth ? 'out' : 'in'
  sliceName.value = ''
  view.value = 'pie'
})

function addSlice(): void {
  const name = sliceName.value.trim()
  if (!name || !canAdd.value) return
  emit('add-slice', current.value.id, name)
  sliceName.value = ''
  view.value = 'pie'
}

function setSlider(group: string, id: string, value: number): void {
  const order = priorities.value[group]
  emit('update:modelValue', { ...priorities.value, [group]: order.map((row) => row.id === id ? { ...row, percent: value } : row) })
}

function move(group: string, id: string, to: number): void {
  const order = [...priorities.value[group]]
  const from = order.findIndex((row) => row.id === id)
  if (from < 0 || to < 0 || to >= order.length || from === to) return
  const [item] = order.splice(from, 1)
  order.splice(to, 0, item)
  emit('update:modelValue', { ...priorities.value, [group]: order })
}
</script>

<template>
  <div class="budget-explorer ranked-budget" :class="{ compact }" :data-level-direction="direction">
    <div class="ranked-budget-navigation" :class="{ 'ranked-root-navigation': trail.length === 1 }">
      <BudgetBreadcrumbs v-if="trail.length > 1" :trail="trail" @navigate="open" />
      <div class="budget-view-toggle">
        <button type="button" :aria-pressed="view === 'pie'" @click="view = 'pie'">{{ t('budget.chart') }}</button>
        <button type="button" :aria-pressed="view === 'tree'" @click="view = 'tree'">{{ t('budget.projects') }}</button>
      </div>
    </div>
    <BudgetLevelPane v-if="customizable" :level="canAdd ? 'add' : 'limited'">
      <div v-if="canAdd" class="budget-add-slice">
        <input v-model="sliceName" maxlength="80" :aria-label="t('budget.sliceName')" :placeholder="t('budget.sliceName')" @keydown.enter.prevent="addSlice" />
        <button type="button" :disabled="!sliceName.trim()" @click="addSlice">{{ t('budget.addSlice') }}</button>
      </div>
    </BudgetLevelPane>
    <p v-if="projection.error" class="error" role="alert">{{ text(projection.error) }}</p>
    <template v-else-if="values && view === 'tree'">
      <ul v-if="readOnly" class="budget-tree-view">
        <BudgetTreeView :node="tree" :absolute="values.absolute" :currency="currency" :remainder-for="remainderFor" @open="open" />
      </ul>
      <p v-if="readOnly" class="status">{{ t('budget.openProject') }}</p>
      <template v-else>
        <p :id="instructions" class="ranked-budget-instructions">{{ t('budget.rankHelp') }}</p>
        <BudgetAllocationTree :node="tree" :rows-for="rowsFor" :currency="currency" :described-by="instructions" :customizable="customizable" :remainder-for="remainderFor"
          @open="open" @slider="setSlider" @move="move" @remove="emit('remove-slice', $event)" />
      </template>
    </template>
    <template v-else-if="values">
      <BudgetLevelPane :level="current.id">
        <div class="ranked-budget-heading">
          <div>
            <h3 ref="groupHeading" tabindex="-1">{{ current.name }}</h3>
            <p>{{ t('budget.levelSummary', { amount: money(amount, currency), share: percent(percentage) }) }}</p>
          </div>
          <button v-if="trail.length > 1" type="button" class="small level-back" @click="open(trail[trail.length - 2].id)">
            <span aria-hidden="true">←</span> {{ t('budget.parent') }}
          </button>
        </div>
      </BudgetLevelPane>
      <div class="ranked-budget-columns">
        <div class="ranked-budget-figure">
          <BudgetDonut :label="current.name" :slices="slices" :amount="amount" :currency="currency" :node-id="current.id"
            :parent-id="trail.at(-2)?.id" @navigate="open" />
        </div>
        <BudgetLevelPane :level="current.id">
          <p v-if="!readOnly" :id="instructions" class="ranked-budget-instructions">{{ t('budget.rankHelp') }}</p>
          <BudgetProjectRows :rows="rows" :currency="currency" :read-only="readOnly" :described-by="instructions" :customizable="customizable"
            @open="open" @slider="(id, value) => setSlider(current.id, id, value)" @move="(id, to) => move(current.id, id, to)" @remove="emit('remove-slice', $event)" />
          <p v-if="!rows.length" class="budget-leaf-note">{{ t(customizable ? 'budget.emptyPersonal' : readOnly ? 'budget.resultLeaf' : 'budget.voteLeaf') }}</p>
          <div v-if="showsRemainder" class="budget-remainder" :class="{ 'has-remainder': relativeRemainder > 0.0000001 }">
            <span class="remainder-swatch" aria-hidden="true" />
            <span>{{ t('budget.unallocated') }}</span>
            <strong>{{ remainderFor(current) }}</strong>
          </div>
        </BudgetLevelPane>
      </div>
    </template>
  </div>
</template>
