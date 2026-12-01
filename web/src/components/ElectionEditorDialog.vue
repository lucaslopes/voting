<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, msg, type Message } from '@/i18n/messages'
import { locales } from '@/i18n/catalogs'
import { formIssue } from '@/i18n/form'
import { computed, nextTick, reactive, ref, watch } from 'vue'

import type { BudgetNode, BudgetPriorities, DialogRequest, ElectionDraft, ImportPreview } from '@/types'
import { cloneTree, treeIndex } from '@/lib/budget'
import { prioritiesFromAllocations } from '@/lib/ranked-budget'
import { pickFile, readJsonFile } from '@/lib/download'
import { MAX_JSON_BYTES } from '@/types'
import { importBundle } from '@/lib/imports'
import { newBudgetNode, validateElectionDraft } from '@/lib/validation'
import { useAppStore } from '@/stores/app'
import ModalDialog from './ModalDialog.vue'
import BudgetBuilder from './BudgetBuilder.vue'
import BudgetExplorer from './BudgetExplorer.vue'
import ThemedSelect from './ThemedSelect.vue'

const { t, text, locale } = useI18n()

const props = defineProps<{
  modelValue: boolean
  request: DialogRequest | null
}>()

const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [] }>()
const store = useAppStore()

const form = reactive({
  kind: 'rating' as 'rating' | 'budget',
  question: '',
  description: '',
  lower_label: t('editor.defaultLow'),
  upper_label: t('editor.defaultHigh'),
  total_budget: 100000,
  currency: locales[locale.value].defaultCurrency,
})
const tree = ref<BudgetNode>(newBudgetNode(t('editor.defaultBudget')))
const suggested = ref<Record<string, number>>({})
const warnings = ref<Message[]>([])
const error = ref<Message | null>(null)
const step = ref<'details' | 'projects'>('details')
const stepHeading = ref<HTMLElement | null>(null)
const invalidProject = ref<string | null>(null)
const preview = ref<BudgetPriorities | null>(null)
const busy = ref(false)
const importing = ref(false)
const editing = computed(() => Boolean(props.request?.record))
const dialogOpen = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})
const isBudget = computed(() => form.kind === 'budget')
const hasSuggestions = computed(() => Object.keys(suggested.value).length > 0)

function starterTree(): BudgetNode {
  const root = newBudgetNode(t('editor.defaultBudget'))
  root.children.push(newBudgetNode(t('editor.firstProject')), newBudgetNode(t('editor.secondProject')))
  return root
}

function applyDefinition(definition: ElectionDraft, sourceSuggestions?: Record<string, number>): void {
  form.kind = definition.kind
  form.question = definition.question
  form.description = definition.description
  form.lower_label = definition.lower_label
  form.upper_label = definition.upper_label
  form.total_budget = definition.total_budget
  form.currency = definition.currency
  tree.value = definition.budget ? cloneTree(definition.budget) : starterTree()
  suggested.value = sourceSuggestions ? { ...sourceSuggestions } : {}
}

function reset(): void {
  step.value = 'details'
  preview.value = null
  error.value = null
  warnings.value = []
  invalidProject.value = null
  busy.value = false
  importing.value = false
  if (props.request?.record) {
    applyDefinition(props.request.record.definition)
  } else if (props.request?.preview) {
    applyDefinition(props.request.preview.definition, props.request.preview.suggested_allocations)
    warnings.value = [...props.request.preview.warnings]
  } else {
    form.kind = 'rating'
    form.question = ''
    form.description = ''
    form.lower_label = t('editor.defaultLow')
    form.upper_label = t('editor.defaultHigh')
    form.total_budget = 100000
    form.currency = locales[locale.value].defaultCurrency
    tree.value = starterTree()
    suggested.value = {}
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) reset()
  },
  { immediate: true },
)
watch(
  () => props.request,
  () => {
    if (props.modelValue) reset()
  },
)

function close(): void {
  emit('update:modelValue', false)
}

function switchKind(): void {
  step.value = 'details'
  error.value = null
  if (form.kind === 'budget' && !tree.value.children.length) tree.value = starterTree()
}

async function importBudget(): Promise<void> {
  importing.value = true
  error.value = null
  try {
    const file = await pickFile()
    if (!file) return
    const data = await readJsonFile(file, MAX_JSON_BYTES)
    const preview: ImportPreview = importBundle(data, locale.value)
    if (preview.definition.kind !== 'budget') {
      error.value = msg('error.importBudget')
      return
    }
    applyDefinition(preview.definition, preview.suggested_allocations)
    warnings.value = preview.warnings
    invalidProject.value = null
  } catch (problem) {
    error.value = errorDetail(problem, 'error.importBudget')
  } finally {
    importing.value = false
  }
}

async function goToStep(next: 'details' | 'projects'): Promise<void> {
  step.value = next
  preview.value = null
  error.value = null
  await nextTick()
  stepHeading.value?.focus()
}

function togglePreview(): void {
  if (preview.value) {
    preview.value = null
    return
  }
  try {
    preview.value = prioritiesFromAllocations(tree.value, hasSuggestions.value ? suggested.value : undefined)
  } catch {
    preview.value = prioritiesFromAllocations(tree.value)
  }
}

async function submit(event: SubmitEvent): Promise<void> {
  if (busy.value) return
  invalidProject.value = null
  if (isBudget.value && step.value === 'projects') {
    const unnamed = [...treeIndex(tree.value).nodes.values()].find((node) => !node.name.trim())
    if (unnamed) {
      await nextTick()
      preview.value = null
      invalidProject.value = unnamed.id
      error.value = msg('editor.nameMissing')
      return
    }
  }
  error.value = formIssue(event)
  if (error.value) return
  if (isBudget.value && step.value === 'details') {
    if (!form.question.trim()) {
      error.value = msg('validation.required', { field: msg('field.question') })
      return
    }
    await goToStep('projects')
    return
  }
  busy.value = true
  try {
    const draft = validateElectionDraft({
      kind: form.kind,
      question: form.question,
      description: form.description,
      lower_label: form.lower_label,
      upper_label: form.upper_label,
      budget: form.kind === 'budget' ? tree.value : null,
      total_budget: Number(form.total_budget),
      currency: form.currency.trim().toUpperCase(),
    })
    if (props.request?.record) {
      await store.editElection(props.request.record.id, draft)
    } else {
      await store.createElection(draft, form.kind === 'budget' && hasSuggestions.value ? suggested.value : undefined)
    }
    emit('saved')
    close()
  } catch (problem) {
    error.value = errorDetail(problem, 'error.saveDecision')
  } finally {
    busy.value = false
  }
}

</script>

<template>
  <ModalDialog v-model="dialogOpen" :title="t(editing ? 'vote.edit' : 'editor.create')" wide>
    <form class="editor-form" novalidate @submit.prevent="submit">
      <ol v-if="isBudget" class="editor-steps" :aria-label="t('editor.steps')">
        <li :aria-current="step === 'details' ? 'step' : undefined"><span>1</span> {{ t('editor.detailsStep') }}</li>
        <li :aria-current="step === 'projects' ? 'step' : undefined"><span>2</span> {{ t('editor.projectsStep') }}</li>
      </ol>
      <section v-if="step === 'details'" class="editor-details">
        <h3 v-if="isBudget" ref="stepHeading" tabindex="-1">{{ t('editor.detailsHeading') }}</h3>
        <ThemedSelect v-model="form.kind" show-label :label="t('editor.kind')" :disabled="busy"
          :options="[{ value: 'rating', label: t('common.kindRating') }, { value: 'budget', label: t('common.kindBudget') }]"
          @update:model-value="switchKind" />
        <label>
          {{ t('editor.question') }}
          <input v-model="form.question" name="question" required maxlength="500" :placeholder="t('editor.questionPlaceholder')" />
        </label>
        <label>
          {{ t('editor.context') }}
          <textarea v-model="form.description" name="description" maxlength="3000" :placeholder="t('editor.contextPlaceholder')" />
        </label>
        <div v-if="!isBudget" class="columns">
          <label>{{ t('editor.lowLabel') }}<input v-model="form.lower_label" name="lower_label" required maxlength="500" /></label>
          <label>{{ t('editor.highLabel') }}<input v-model="form.upper_label" name="upper_label" required maxlength="500" /></label>
        </div>
        <div v-else class="columns">
          <label>
            {{ t('editor.total') }}
            <input v-model.number="form.total_budget" name="total_budget" type="number" min="0.01" max="1000000000000" step="0.01" required />
          </label>
          <label>
            {{ t('editor.currency') }}
            <input v-model="form.currency" name="currency" maxlength="3" pattern="[A-Z]{3}" required
              :placeholder="locales[locale].defaultCurrency" @input="form.currency = form.currency.toUpperCase()" />
          </label>
        </div>
      </section>
      <section v-else>
        <div class="editor-projects-heading">
          <h3 ref="stepHeading" tabindex="-1">{{ t('editor.projectsHeading') }}</h3>
          <p>{{ t('editor.projectsIntro') }}</p>
        </div>
        <BudgetExplorer v-if="preview" v-model="preview" :tree="tree" :total="Number(form.total_budget)" :currency="form.currency" />
        <BudgetBuilder v-else :tree="tree" :total="Number(form.total_budget)" :currency="form.currency"
          :suggestions="suggested" :invalid-project="invalidProject" @structure-change="suggested = {}" />
        <div class="editor-inline-actions">
          <button type="button" :disabled="!tree.children.length || busy" @click="togglePreview">
            {{ t(preview ? 'editor.backToProjects' : 'editor.tryVoting') }}
          </button>
          <button v-if="!preview" type="button" :disabled="importing || busy" @click="importBudget">
            {{ t(importing ? 'editor.openingFile' : 'editor.importBudget') }}
          </button>
          <span v-if="hasSuggestions" class="status">{{ t('editor.suggestions', { count: Object.keys(suggested).length }) }}</span>
        </div>
      </section>
      <ul v-if="warnings.length" class="warnings">
        <li v-for="warning in warnings" :key="warning.key">{{ text(warning) }}</li>
      </ul>
      <p v-if="error" class="error" role="alert">{{ text(error) }}</p>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="close">{{ t('common.cancel') }}</button>
        <button v-if="isBudget && step === 'projects'" type="button" :disabled="busy" @click="goToStep('details')">{{ t('editor.backToDetails') }}</button>
        <button type="submit" class="primary" :disabled="busy || importing">
          {{ t(busy ? (editing ? 'common.saving' : 'editor.createKeys') : isBudget && step === 'details' ? 'editor.toProjects'
            : editing ? 'editor.saveChanges' : isBudget ? 'editor.publishBudget' : 'workspace.create') }}
        </button>
      </div>
    </form>
  </ModalDialog>
</template>
