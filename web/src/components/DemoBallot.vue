<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from '@/i18n'
import { cloneTree, treeIndex } from '@/lib/budget'
import { newBudgetNode } from '@/lib/validation'
import { routeHref } from '@/lib/routes'

import {
  demoBudgetCurrency, demoBudgetResult, demoBudgetTotal, demoDecisions, demoRatingResult,
  exampleVoteCount, initialDemoPriorities, localizedDemoBudget, reconcileDemoPriorities, type DemoBallot, type DemoBallots, type DemoKind,
} from '@/lib/demo'
import { copyPriorities } from '@/lib/ranked-budget'
import BudgetExplorer from './BudgetExplorer.vue'

const props = defineProps<{ kind: DemoKind; ballots: DemoBallots; save: (ballot: DemoBallot) => boolean }>()

const decision = demoDecisions[props.kind]
const historyHref = routeHref('workspace', { practice: props.kind })
const editing = ref(props.ballots[props.kind] === null)
const score = ref(props.ballots.rating ?? 50)
const draft = ref(copyPriorities(props.ballots.budget ?? initialDemoPriorities()))
const originalTree = localizedDemoBudget((key) => key)
const personalTree = ref(cloneTree(props.ballots.budgetTree ?? originalTree))
const scope = ref<'result' | 'own'>('own')
const budgetSaved = computed(() => props.ballots.budget !== null)
const dirty = computed(() => budgetSaved.value && (
  JSON.stringify(draft.value) !== JSON.stringify(props.ballots.budget) ||
  JSON.stringify(personalTree.value) !== JSON.stringify(props.ballots.budgetTree ?? originalTree)
))
const panelTitle = ref<HTMLElement | null>(null)
const historyLink = ref<HTMLAnchorElement | null>(null)
const saveFailed = ref(false)

const ratingResult = computed(() => props.ballots.rating === null ? null : demoRatingResult(props.ballots.rating))
const budgetResult = computed(() => props.ballots.budget === null ? null : demoBudgetResult(props.ballots.budget, props.ballots.budgetTree))
const { t, money, number } = useI18n()
const tree = computed(() => localizedDemoBudget(t, scope.value === 'result' ? props.ballots.budgetTree : personalTree.value))
const budgetAmount = (amount: number) => money(amount, demoBudgetCurrency, { maximumFractionDigits: 0 })

async function submit(): Promise<void> {
  if (props.kind === 'budget' && (scope.value !== 'own' || (budgetSaved.value && !dirty.value))) return
  saveFailed.value = !props.save(props.kind === 'rating'
    ? { kind: 'rating', value: score.value }
    : { kind: 'budget', value: copyPriorities(draft.value), tree: cloneTree(personalTree.value) })
  if (saveFailed.value) return
  if (props.kind === 'budget') {
    await nextTick()
    historyLink.value?.focus({ preventScroll: true })
    return
  }
  editing.value = false
  void focusPanel()
}

function addSlice(group: string, name: string): void {
  const node = treeIndex(personalTree.value).nodes.get(group)
  if (!node) return
  node.children.push(newBudgetNode(name))
  draft.value = reconcileDemoPriorities(personalTree.value, draft.value)
}

function removeSlice(id: string): void {
  const parent = treeIndex(personalTree.value).parents.get(id)
  if (!parent) return
  parent.children = parent.children.filter((child) => child.id !== id)
  draft.value = reconcileDemoPriorities(personalTree.value, draft.value)
}

function edit(): void {
  score.value = props.ballots.rating ?? 50
  editing.value = true
  void focusPanel()
}

async function focusPanel(): Promise<void> {
  await nextTick()
  panelTitle.value?.focus()
}
</script>

<template>
  <div class="sample" :class="kind">
    <a class="back-link" :href="routeHref('home')"><span aria-hidden="true">←</span> {{ t('demo.back') }}</a>
    <div class="sample-heading">
      <p class="demo-type">{{ t(decision.type) }} <span>· {{ t('demo.example') }}</span></p>
      <h1 tabindex="-1">{{ t(decision.title) }}</h1>
      <p>{{ t(decision.description, { amount: budgetAmount(demoBudgetTotal) }) }}</p>
    </div>

    <div class="sample-layout" :class="{ 'sample-budget-layout': kind === 'budget' }">
      <form v-if="kind === 'budget'" class="sample-panel" @submit.prevent="submit">
        <h2>{{ t('demo.budgetQuestion') }}</h2>
        <p v-if="dirty" class="sample-instruction">{{ t('demo.unsavedBudget') }}</p>
        <div v-if="budgetSaved" class="budget-view-toggle sample-result-tabs" :aria-label="t('demo.budgetResultView')" role="group">
          <button type="button" :aria-pressed="scope === 'own'" @click="scope = 'own'">{{ t('demo.myAllocation') }}</button>
          <button type="button" :aria-pressed="scope === 'result'" @click="scope = 'result'">{{ t('demo.result') }}</button>
        </div>
        <p v-if="scope === 'result'" class="sample-instruction">{{ t('demo.sampleCount', { count: exampleVoteCount }) }}</p>
        <BudgetExplorer v-model="draft" :tree="tree" :total="demoBudgetTotal" :currency="demoBudgetCurrency" address="demo"
          :customizable="scope === 'own'" :read-only="scope === 'result'" :result-percentages="scope === 'result' ? budgetResult : null"
          @add-slice="addSlice" @remove-slice="removeSlice" />
        <div class="sample-actions">
          <button v-if="scope === 'own' && (!budgetSaved || dirty)" class="primary" type="submit">
            {{ t(budgetSaved ? 'demo.saveBudgetChanges' : 'demo.submit') }}
          </button>
          <span v-if="!budgetSaved && !saveFailed">{{ t('demo.noSignup') }}</span>
          <p v-if="saveFailed && (!budgetSaved || dirty)" class="sample-save-error error" role="alert">{{ t('demo.storageFailed') }}</p>
          <template v-if="budgetSaved && !dirty">
            <strong class="sample-save-confirmation" role="status">
              <span aria-hidden="true">✓</span> {{ t('demo.saved') }}
            </strong>
            <a ref="historyLink" class="demo-action" :href="historyHref">{{ t('demo.openVoteHistory') }} <span aria-hidden="true">→</span></a>
          </template>
        </div>
      </form>

      <form v-else-if="editing" class="sample-panel" @submit.prevent="submit">
        <h2 ref="panelTitle" tabindex="-1"><label for="demo-score">{{ t('demo.ratingQuestion') }}</label></h2>
        <output class="sample-score" for="demo-score"><strong>{{ number(score) }}</strong><span> / {{ number(100) }}</span></output>
        <input id="demo-score" v-model.number="score" type="range" min="0" max="100" step="1"
          :aria-valuetext="t('demo.scoreOutOf', { score })" aria-describedby="demo-score-endpoints" />
        <div id="demo-score-endpoints" class="sample-endpoints"><span>{{ t('demo.scoreOppose') }}</span><span>{{ t('demo.scoreSupport') }}</span></div>
        <div class="sample-actions">
          <button class="primary" type="submit">{{ t('demo.submit') }}</button>
          <span v-if="!saveFailed">{{ t('demo.noSignup') }}</span>
          <p v-else class="sample-save-error error" role="alert">{{ t('demo.storageFailed') }}</p>
        </div>
      </form>

      <section v-else class="sample-panel sample-result" aria-labelledby="saved-vote-title">
        <h2 id="saved-vote-title" ref="panelTitle" tabindex="-1">
          <span class="vote-check" aria-hidden="true">✓</span> {{ t('demo.saved') }}
        </h2>
        <div v-if="ratingResult !== null" class="result-box">
          <h3>{{ t('demo.result') }}</h3>
          <p>{{ t('demo.sampleCount', { count: exampleVoteCount }) }}</p>
          <p class="sample-score"><strong>{{ number(ratingResult, { maximumFractionDigits: 2 }) }}</strong><span> / {{ number(100) }}</span></p>
          <p>{{ t('demo.averageRating', { score: ballots.rating ?? 0 }) }}</p>
        </div>
        <div class="sample-actions">
          <button type="button" @click="edit">{{ t('demo.edit') }}</button>
          <a class="demo-action" :href="historyHref">{{ t('demo.openVoteHistory') }} <span aria-hidden="true">→</span></a>
        </div>
      </section>

      <aside class="sample-aside">
        <div class="sample-cover" :style="{ backgroundImage: `url('${decision.cover}')` }" aria-hidden="true" />
        <p>{{ t('demo.disclosure') }}</p>
      </aside>
    </div>
  </div>
</template>
