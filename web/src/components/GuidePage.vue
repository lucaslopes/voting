<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from '@/i18n'
import { readRoute, routeHref } from '@/lib/routes'
import { guideLessons } from '@/lib/guide-lessons'
import GuideStepCard from './GuideStepCard.vue'
import SearchGuide from './SearchGuide.vue'

const { locale } = useI18n()
const c = computed(() => guideLessons[locale.value])
const hash = ref(location.hash)
const heading = ref<HTMLElement | null>(null)
const stepHeading = ref<HTMLElement | null>(null)
let openingFromMenu = false
const route = computed(() => readRoute(hash.value))
const lesson = computed(() => c.value.lessons.find((item) => item.id === route.value.lesson))
const index = computed(() => Math.min(Math.max((route.value.step ?? 1) - 1, 0), (lesson.value?.steps.length ?? 1) - 1))
const step = computed(() => lesson.value?.steps[index.value])
const all = computed(() => route.value.view === 'all')
const pt = computed(() => locale.value === 'pt-BR')
const progress = computed(() => c.value.progress.replace('{current}', String(index.value + 1)).replace('{total}', String(lesson.value?.steps.length ?? 0)))

// Step numbers are part of shared URLs. Keep the order stable when editing a lesson.
function stepHref(id: string, position: number, showAll = false): string {
  return routeHref('guide', { lesson: id, step: position + 1, view: showAll ? 'all' : null })
}
async function focusCurrent(showOverview = false): Promise<void> {
  await nextTick()
  const target = lesson.value && !all.value && !showOverview ? stepHeading.value : heading.value
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'start', behavior: 'auto' })
}
function onHashChange(): void {
  hash.value = location.hash
  const showOverview = openingFromMenu
  openingFromMenu = false
  if (readRoute(hash.value).page === 'guide') void focusCurrent(showOverview)
}
function openSearchResult(id: string, position: number): void {
  const target = stepHref(id, position)
  if (location.hash === target) void focusCurrent()
  else location.hash = target
}
onMounted(() => window.addEventListener('hashchange', onHashChange))
onUnmounted(() => window.removeEventListener('hashchange', onHashChange))
</script>

<template>
  <article class="guide-page guide-friendly">
    <a class="back-link" :href="routeHref('home')">{{ pt ? 'Voltar ao início' : 'Back to home' }}</a>
    <template v-if="!lesson">
      <header class="guide-hero"><p class="guide-eyebrow">COMMON GROUND</p><h1 ref="heading" tabindex="-1">{{ c.welcome }}</h1><p>{{ c.lead }}</p><p>{{ pt ? 'Primeira vez? Comece pelo treino. Os outros caminhos são para necessidades diferentes; não é preciso fazer todos.' : 'First time? Start with practice. The other paths meet different needs; you do not need to complete them all.' }}</p></header>
      <SearchGuide @select="openSearchResult" />
      <section aria-labelledby="choose-guide"><h2 id="choose-guide">{{ c.choose }}</h2>
        <div class="guide-paths"><article v-for="item in c.lessons" :key="item.id" class="guide-path">
          <h3>{{ item.title }}</h3><p>{{ item.intro }}</p><a class="guide-path-button" :href="stepHref(item.id, 0)" @click="openingFromMenu = true">{{ item.title }}</a>
        </article></div>
      </section>
      <section class="guide-overview" :aria-label="pt ? 'Como a votação acontece' : 'How a vote happens'">
        <h2>{{ pt ? 'Como uma votação por arquivo acontece' : 'How a vote by file happens' }}</h2>
        <p>{{ pt ? 'Cada pessoa faz sua parte. O arquivo leva a votação de uma pessoa para outra.' : 'Each person does their part. The file carries the vote from one person to another.' }}</p>
        <ol class="guide-overview-flow">
          <li>{{ pt ? 'A pessoa que organiza cria a pergunta' : 'The organizer creates the question' }}</li>
          <li>{{ pt ? 'Ela envia o arquivo para você' : 'They send the file to you' }}</li>
          <li>{{ pt ? 'Você abre, vota e devolve o arquivo' : 'You open it, vote and send it back' }}</li>
          <li>{{ pt ? 'A pessoa que organiza reúne os votos' : 'The organizer gathers the votes' }}</li>
        </ol>
        <p>{{ pt ? 'No caminho SyftBox, cada pessoa usa o app instalado e o programa ajuda a levar as informações pela rede.' : 'With SyftBox, each person uses the installed app, and the program helps carry information across the network.' }}</p>
      </section><p class="guide-help">{{ c.help }}</p>
    </template>
    <template v-else-if="step">
      <div class="guide-lesson-head"><a class="guide-menu-button" :href="routeHref('guide')">{{ c.menu }}</a>
        <h1 ref="heading" tabindex="-1">{{ lesson.title }}</h1><p>{{ lesson.intro }}</p>
      </div>
      <SearchGuide @select="openSearchResult" />
      <nav class="guide-toc" :aria-label="pt ? 'Sumário deste tutorial' : 'Tutorial contents'">
        <h2>{{ pt ? 'Escolha um passo' : 'Choose a step' }}</h2>
        <p>{{ pt ? 'Você pode abrir qualquer passo ou ler o tutorial inteiro.' : 'Open any step or read the whole tutorial.' }}</p>
        <ol><li v-for="(item, position) in lesson.steps" :key="position"><a :href="stepHref(lesson.id, position)" :aria-current="!all && position === index ? 'step' : undefined">{{ item.title }}</a></li></ol>
      </nav>
      <nav class="guide-view-switch" :aria-label="pt ? 'Como ler o tutorial' : 'How to read this tutorial'">
        <a :href="stepHref(lesson.id, index)" :aria-current="!all ? 'page' : undefined">{{ pt ? 'Um passo por vez' : 'One step at a time' }}</a>
        <a :href="stepHref(lesson.id, index, true)" :aria-current="all ? 'page' : undefined">{{ pt ? 'Ver todos os passos' : 'See all steps' }}</a>
      </nav>
      <template v-if="!all">
        <h2 ref="stepHeading" tabindex="-1">{{ step.title }}</h2><p class="guide-progress">{{ progress }}</p>
        <GuideStepCard :key="`${lesson.id}-${index}`" :step="step" />
        <nav class="guide-pagination" :aria-label="pt ? 'Navegação dos passos' : 'Step navigation'">
          <a v-if="index > 0" :href="stepHref(lesson.id, index - 1)">{{ c.previous }}</a><span v-else></span>
          <a v-if="index < lesson.steps.length - 1" class="guide-next" :href="stepHref(lesson.id, index + 1)">{{ c.next }}</a>
          <a v-else class="guide-next" :href="routeHref('guide')">{{ c.finish }}</a>
        </nav>
      </template>
      <section v-else class="guide-all-steps" :aria-label="pt ? 'Todos os passos' : 'All steps'">
        <p>{{ pt ? 'Leia os passos no seu ritmo. Abrir outro site é opcional.' : 'Read at your own pace. Opening another site is optional.' }}</p>
        <article v-for="(item, position) in lesson.steps" :key="position">
          <h2>{{ position + 1 }}. {{ item.title }}</h2>
          <GuideStepCard :step="item" />
          <a :href="stepHref(lesson.id, position)">{{ pt ? 'Abrir e compartilhar este passo' : 'Open and share this step' }}</a>
        </article>
      </section>
      <p class="guide-help">{{ c.help }}</p>
    </template>
  </article>
</template>
