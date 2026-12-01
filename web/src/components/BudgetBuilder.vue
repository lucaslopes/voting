<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from '@/i18n'
import { useBudgetNavigation } from '@/composables/useBudgetNavigation'
import { budgetColor, countNodes, layout } from '@/lib/budget'
import { newBudgetNode } from '@/lib/validation'
import { MAX_DEPTH, MAX_NODES, MAX_SIBLINGS, type BudgetNode } from '@/types'
import BudgetBreadcrumbs from './BudgetBreadcrumbs.vue'
import BudgetDonut, { type BudgetSlice } from './BudgetDonut.vue'

const props = defineProps<{
  tree: BudgetNode
  total: number
  currency: string
  suggestions: Record<string, number>
  invalidProject?: string | null
}>()
const emit = defineEmits<{ 'structure-change': [] }>()
const { t, money } = useI18n()
const { current, trail, goTo } = useBudgetNavigation(() => props.tree)
const heading = ref<HTMLElement | null>(null)
const fieldList = ref<HTMLElement | null>(null)
const totalNodes = computed(() => countNodes(props.tree))
const canAdd = computed(() => trail.value.length - 1 < MAX_DEPTH && current.value.children.length < MAX_SIBLINGS && totalNodes.value < MAX_NODES)
const confirmation = ref<BudgetNode | null>(null)

const preview = computed(() => {
  try {
    return layout({ tree: props.tree, total: props.total, allocations: props.suggestions })
  } catch {
    return layout({ tree: props.tree, total: props.total })
  }
})
const amount = computed(() => preview.value.absolute[current.value.id]?.amount ?? 0)
const chart = computed<BudgetSlice[]>(() => current.value.children.map((node, index) => ({
  id: node.id,
  label: node.name.trim() || t('budget.newProject'),
  percent: preview.value.allocations[node.id],
  color: budgetColor(node, index),
  interactive: true,
})))

watch(() => props.invalidProject, (id) => {
  if (!id) return
  const openParent = (group: BudgetNode): boolean => {
    if (group.children.some((child) => child.id === id)) {
      goTo(group.id)
      return true
    }
    return group.children.some(openParent)
  }
  if (id === props.tree.id) goTo(id)
  else openParent(props.tree)
  void focusName(id)
}, { immediate: true })

async function focusName(id: string): Promise<void> {
  await nextTick()
  fieldList.value?.querySelector<HTMLInputElement>(`[data-project-name="${id}"]`)?.focus()
}

async function open(id: string): Promise<void> {
  confirmation.value = null
  goTo(id)
  await nextTick()
  heading.value?.focus({ preventScroll: true })
}

function add(): void {
  if (!canAdd.value) return
  const node = newBudgetNode(t('budget.newProject'))
  current.value.children.push(node)
  emit('structure-change')
  void focusName(node.id)
}

function move(index: number, delta: -1 | 1): void {
  const rows = current.value.children
  const to = index + delta
  if (to < 0 || to >= rows.length) return
  const [node] = rows.splice(index, 1)
  rows.splice(to, 0, node)
}

function remove(node: BudgetNode): void {
  if (node.children.length && confirmation.value?.id !== node.id) {
    confirmation.value = node
    return
  }
  const index = current.value.children.findIndex((child) => child.id === node.id)
  if (index >= 0) current.value.children.splice(index, 1)
  confirmation.value = null
  emit('structure-change')
}
</script>

<template>
  <section class="budget-builder ranked-budget" :aria-label="t('editor.projectsStep')">
    <BudgetBreadcrumbs v-if="trail.length > 1" :trail="trail" @navigate="open" />
    <div class="ranked-budget-heading">
      <div>
        <h3 ref="heading" tabindex="-1">{{ current.name.trim() || t('budget.name') }}</h3>
        <p>{{ t('editor.groupInstructions') }}</p>
      </div>
      <button v-if="trail.length > 1" type="button" class="small level-back" @click="open(trail[trail.length - 2].id)">
        <span aria-hidden="true">←</span> {{ t('budget.parent') }}
      </button>
    </div>

    <div class="ranked-budget-columns" ref="fieldList">
      <div class="ranked-budget-figure">
        <BudgetDonut :label="current.name" :slices="chart" :amount="amount" :currency="currency" :node-id="current.id"
          :parent-id="trail.at(-2)?.id" @navigate="open" />
        <p class="builder-preview-note">{{ t('editor.previewNote', { amount: money(amount, currency) }) }}</p>
      </div>
      <div class="builder-fields">
        <label v-if="trail.length === 1" class="builder-root-name">
          {{ t('budget.budgetName') }}
          <input v-model="current.name" :data-project-name="current.id" :aria-invalid="invalidProject === current.id" maxlength="500" required />
        </label>
        <ol v-if="current.children.length" class="ranked-projects">
          <li v-for="(node, index) in current.children" :key="node.id" class="ranked-project builder-project">
            <div class="builder-project-edit">
              <input type="color" class="builder-color" :value="budgetColor(node, index)" :aria-label="t('budget.projectColor')"
                @input="node.color = ($event.target as HTMLInputElement).value" />
              <label class="builder-project-name">
                {{ t('editor.numberedProject', { number: index + 1 }) }}
                <input v-model="node.name" :data-project-name="node.id" :aria-invalid="invalidProject === node.id" maxlength="500" required />
              </label>
              <div class="rank-controls" v-if="current.children.length > 1">
                <button type="button" :disabled="index === 0" :aria-label="t('budget.raise', { project: node.name })" @click="move(index, -1)">↑</button>
                <button type="button" :disabled="index === current.children.length - 1" :aria-label="t('budget.lower', { project: node.name })" @click="move(index, 1)">↓</button>
              </div>
            </div>
            <div v-if="confirmation?.id === node.id" class="builder-project-actions">
              <p>{{ t('editor.removeBranch', { name: node.name }) }}</p>
              <button type="button" class="small" @click="confirmation = null">{{ t('common.cancel') }}</button>
              <button type="button" class="small danger" @click="remove(node)">{{ t('budget.remove') }}</button>
            </div>
            <div v-else class="builder-project-actions">
              <button type="button" class="small" @click="open(node.id)">
                {{ t(node.children.length ? 'editor.editSubprojects' : 'editor.addSubprojects') }} <span aria-hidden="true">›</span>
              </button>
              <button type="button" class="small link builder-remove" :aria-label="t('editor.removeNamed', { name: node.name })" @click="remove(node)">
                {{ t('budget.remove') }}
              </button>
            </div>
          </li>
        </ol>
        <p v-else class="budget-leaf-note">{{ t(trail.length === 1 ? 'editor.emptyProjects' : 'editor.emptySubprojects') }}</p>
        <button v-if="canAdd" type="button" class="builder-add" @click="add">
          {{ t(trail.length > 1 ? 'budget.addChild' : 'budget.addProject') }}
        </button>
        <p v-else class="status">{{ t('editor.projectLimit') }}</p>
      </div>
    </div>
  </section>
</template>
