<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { demoBudgetCurrency, demoBudgetTotal, demoDecisions, type DemoBallots } from '@/lib/demo'
import { routeHref } from '@/lib/routes'
import { useI18n } from '@/i18n'
import { useAppStore } from '@/stores/app'

defineProps<{ ballots: DemoBallots }>()
const { t, money } = useI18n()
const { activeProfile, elections } = storeToRefs(useAppStore())
const createdVotes = computed(() => activeProfile.value ? elections.value.filter((record) => record.is_owner) : [])
</script>

<template>
  <section class="welcome" aria-labelledby="welcome-title">
    <div class="welcome-content">
      <p class="demo-label">{{ t('demo.mode') }}</p>
      <h1 id="welcome-title" tabindex="-1">{{ t('demo.heading') }}</h1>
      <p>{{ t('demo.intro') }}</p>
    </div>
    <div class="welcome-decoration" aria-hidden="true" />
  </section>

  <section v-if="createdVotes.length" class="demo-section" aria-labelledby="demo-created-title">
    <div class="section-heading">
      <h2 id="demo-created-title">{{ t('demo.createdVotes') }}</h2>
    </div>
    <div class="demo-grid">
      <article v-for="record in createdVotes" :key="record.id" class="demo-card demo-created-card">
        <div class="demo-card-content">
          <div class="meta">
            <span class="badge">{{ t(record.definition.kind === 'budget' ? 'common.kindBudget' : 'common.kindRating') }}</span>
            <span :class="record.status">{{ t(record.status === 'open' ? 'common.statusOpen' : 'common.statusClosed') }}</span>
          </div>
          <h3 :id="`demo-vote-${record.id}`">{{ record.definition.question }}</h3>
          <a class="demo-action" :href="routeHref('workspace', { election: record.id })" :aria-describedby="`demo-vote-${record.id}`">
            {{ t('workspace.openSaved') }} <span aria-hidden="true">→</span>
          </a>
        </div>
      </article>
    </div>
  </section>

  <section class="demo-section" aria-labelledby="demo-title">
    <div class="section-heading">
      <h2 id="demo-title">{{ t('demo.choose') }}</h2>
      <p>{{ t('demo.local') }}</p>
    </div>

    <div class="demo-grid">
      <article v-for="decision in demoDecisions" :key="decision.kind" class="demo-card" :class="decision.kind">
        <div class="demo-cover" :style="{ backgroundImage: `url('${decision.cover}')` }" aria-hidden="true" />
        <div class="demo-card-content">
          <span class="demo-card-status" :class="{ 'is-saved': ballots[decision.kind] !== null }">
            {{ t(ballots[decision.kind] !== null ? 'demo.savedBadge' : 'demo.openBadge') }}
          </span>
          <p class="demo-type">{{ t(decision.type) }}</p>
          <h3>{{ t(decision.title) }}</h3>
          <p class="demo-description">{{ t(decision.description, { amount: money(demoBudgetTotal, demoBudgetCurrency, { maximumFractionDigits: 0 }) }) }}</p>
          <a class="demo-action" :href="decision.href">
            {{ t(ballots[decision.kind] !== null ? decision.view : decision.action) }}
            <span aria-hidden="true">→</span>
          </a>
        </div>
      </article>
    </div>
  </section>
</template>
