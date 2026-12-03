<script setup lang="ts">
import {
  AppWindow, Bike, BookOpen, Check, CircleHelp, ClipboardList, FileDown, FileText,
  House, Layers, Link, ListOrdered, Network, Search, Send, SlidersHorizontal, Terminal,
} from '@lucide/vue'
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from '@/i18n'
import { demoDecisions } from '@/lib/demo'
import { guideLessons } from '@/lib/guide-lessons'
import { readRoute, routeHref } from '@/lib/routes'
import GuideContents from './GuideContents.vue'
import GuideStepCard from './GuideStepCard.vue'
import ModalDialog from './ModalDialog.vue'
import SearchGuide from './SearchGuide.vue'
import '@/guide.css'

const { locale, t } = useI18n()
const homeHref = routeHref('home')
const guideHref = routeHref('guide')
const route = ref(readRoute(location.hash))
const lessons = computed(() => guideLessons[locale.value].lessons)
const lesson = computed(() => lessons.value.find((item) => item.id === route.value.lesson))
const index = computed(() => (route.value.step ?? 1) - 1)
const step = computed(() => lesson.value?.steps[index.value])
const all = computed(() => route.value.view === 'all')
const practice = computed(() => lessons.value.find((item) => item.id === 'practice'))
const otherLessons = computed(() => lessons.value.filter((item) => item.id !== 'practice'))
const lessonIcons = new Map([
  ['practice', Bike], ['participant', FileDown], ['organizer', ClipboardList],
  ['network', Network], ['privacy', CircleHelp],
])
const practiceIcons = [AppWindow, Bike, SlidersHorizontal, Check]
const stepIcon = computed(() => {
  if (lesson.value?.id === 'practice') return practiceIcons[index.value]
  if (step.value?.command) return Terminal
  if (step.value?.link) return AppWindow
  return lessonIcons.get(lesson.value?.id ?? '') ?? BookOpen
})
const overview = [
  { label: 'guide.fileCreate', icon: FileText },
  { label: 'guide.fileShare', icon: FileDown },
  { label: 'guide.fileVote', icon: Send },
  { label: 'guide.fileCount', icon: ClipboardList },
] as const

const guideTop = ref<HTMLElement | null>(null)
const pageHeading = ref<HTMLElement | null>(null)
const stepHeading = ref<HTMLElement | null>(null)
const firstInReading = ref<HTMLElement | null>(null)
const searchOpen = ref(false)
const indexOpen = ref(false)
const linkStatus = ref<'copied' | 'failed' | null>(null)

// Step numbers are part of shared URLs. Keep the order stable when editing a lesson.
function stepHref(id: string, position: number, showAll = false): string {
  return routeHref('guide', { lesson: id, step: position + 1, view: showAll ? 'all' : null })
}

const contents = computed(() => {
  const current = lesson.value
  return current?.steps.map((item, position) => ({
    title: item.title,
    href: stepHref(current.id, position, all.value),
  })) ?? []
})

function focusInView(target: HTMLElement | null, scrollTarget = target): void {
  if (!target) return
  target.focus({ preventScroll: true })
  const { top, bottom } = target.getBoundingClientRect()
  if (top < 0 || bottom > window.innerHeight - 64) {
    scrollTarget?.scrollIntoView({ block: 'start' })
  }
}

async function onHashChange(): Promise<void> {
  const previous = route.value
  const next = readRoute(location.hash)
  if (next.page !== 'guide') return
  if (next.lesson === previous.lesson && next.step === previous.step && next.view === previous.view) return

  route.value = next
  searchOpen.value = false
  indexOpen.value = false
  linkStatus.value = null
  await nextTick()

  if (!next.lesson) {
    focusInView(pageHeading.value, guideTop.value)
  } else if (all.value) {
    const target = previous.view === 'all'
      ? document.getElementById(`guide-step-${index.value + 1}`)
      : firstInReading.value
    focusInView(target)
  } else {
    focusInView(stepHeading.value, guideTop.value)
  }
}

async function openSearchResult(id: string, position: number): Promise<void> {
  const target = stepHref(id, position)
  if (location.hash !== target) {
    location.hash = target
    return
  }
  searchOpen.value = false
  await nextTick()
  focusInView(stepHeading.value, guideTop.value)
}

async function copyStepLink(): Promise<void> {
  if (!lesson.value) return
  const current = location.hash
  const address = new URL(location.pathname, location.origin)
  address.hash = stepHref(lesson.value.id, index.value)
  let status: 'copied' | 'failed'
  try {
    await navigator.clipboard.writeText(address.href)
    status = 'copied'
  } catch {
    status = 'failed'
  }
  if (location.hash === current) linkStatus.value = status
}

onMounted(() => {
  window.addEventListener('hashchange', onHashChange)
  if (all.value && index.value > 0) {
    focusInView(document.getElementById(`guide-step-${index.value + 1}`))
  }
})
onUnmounted(() => window.removeEventListener('hashchange', onHashChange))
</script>

<template>
  <article ref="guideTop" class="guide-page">
    <div class="guide-topline">
      <a class="guide-control guide-back" :href="lesson ? guideHref : homeHref">
        <BookOpen v-if="lesson" :size="18" aria-hidden="true" />
        <House v-else :size="18" aria-hidden="true" />
        {{ t(lesson ? 'guide.tutorials' : 'guide.home') }}
      </a>
      <div class="guide-tools">
        <button v-if="lesson" type="button" class="guide-control guide-mobile-index" aria-haspopup="dialog" @click="indexOpen = true">
          <ListOrdered :size="18" aria-hidden="true" /> {{ t('guide.index') }}
        </button>
        <button type="button" class="guide-control" aria-haspopup="dialog" @click="searchOpen = true">
          <Search :size="18" aria-hidden="true" /> {{ t('guide.search') }}
        </button>
      </div>
    </div>

    <template v-if="!lesson">
      <header class="guide-hero">
        <div class="guide-hero-content">
          <h1 ref="pageHeading" tabindex="-1">{{ t('nav.help') }}</h1>
          <p>{{ t('guide.intro') }}</p>
          <a v-if="practice" class="guide-action guide-action--primary guide-path-button" :href="stepHref(practice.id, 0)">
            <Bike :size="20" aria-hidden="true" /> {{ t('guide.tryPractice') }}
          </a>
        </div>
        <img :src="demoDecisions.rating.cover" alt="" />
      </header>

      <section class="guide-topics" aria-labelledby="choose-guide">
        <h2 id="choose-guide">{{ t('guide.moreTopics') }}</h2>
        <ul class="guide-paths">
          <li v-for="item in otherLessons" :key="item.id">
            <a class="guide-path-button guide-path" :href="stepHref(item.id, 0)">
              <span class="guide-path-icon"><component :is="lessonIcons.get(item.id)" :size="22" aria-hidden="true" /></span>
              <span>
                <strong>{{ item.title }}</strong>
                <span class="guide-path-intro">{{ item.intro }}</span>
              </span>
            </a>
          </li>
        </ul>
      </section>

      <details class="guide-overview">
        <summary><FileText :size="19" aria-hidden="true" /> {{ t('guide.fileOverview') }}</summary>
        <ol class="guide-overview-flow">
          <li v-for="{ label, icon } in overview" :key="label">
            <component :is="icon" :size="20" aria-hidden="true" />
            {{ t(label) }}
          </li>
        </ol>
      </details>
    </template>

    <div v-else-if="step" class="guide-layout">
      <aside class="guide-sidebar">
        <p><ListOrdered :size="19" aria-hidden="true" /> {{ t('guide.inThisTutorial') }}</p>
        <GuideContents :entries="contents" :current="index" />
      </aside>

      <div class="guide-work">
        <header class="guide-lesson-head">
          <h1 ref="pageHeading" tabindex="-1">{{ lesson.title }}</h1>
          <p>{{ lesson.intro }}</p>
        </header>

        <nav class="guide-view-switch" :aria-label="t('guide.readingMode')">
          <a :href="stepHref(lesson.id, index)" :aria-current="!all ? 'page' : undefined">
            <Layers :size="17" aria-hidden="true" /> {{ t('guide.byStep') }}
          </a>
          <a :href="stepHref(lesson.id, index, true)" :aria-current="all ? 'page' : undefined">
            <BookOpen :size="17" aria-hidden="true" /> {{ t('guide.allSteps') }}
          </a>
        </nav>

        <section v-if="!all" class="guide-step-panel" aria-labelledby="guide-current-step">
          <div class="guide-step-meta">
            <p class="guide-progress">{{ t('guide.progress', { current: index + 1, total: lesson.steps.length }) }}</p>
            <button type="button" class="guide-control guide-copy-link" @click="copyStepLink">
              <Check v-if="linkStatus === 'copied'" :size="17" aria-hidden="true" />
              <Link v-else :size="17" aria-hidden="true" />
              {{ t('guide.copyLink') }}
            </button>
          </div>
          <progress class="guide-progress-track" :value="index + 1" :max="lesson.steps.length" aria-hidden="true" />
          <div class="guide-step-title">
            <span class="guide-step-icon"><component :is="stepIcon" :size="24" aria-hidden="true" /></span>
            <h2 id="guide-current-step" ref="stepHeading" tabindex="-1">{{ step.title }}</h2>
          </div>
          <p class="guide-link-status" role="status">
            {{ linkStatus ? t(linkStatus === 'copied' ? 'guide.linkCopied' : 'guide.linkCopyFailed') : '' }}
          </p>
          <GuideStepCard :key="`${lesson.id}-${index}`" :step="step" />
          <nav class="guide-pagination" :aria-label="t('guide.stepNavigation')">
            <a v-if="index > 0" class="guide-action" :href="stepHref(lesson.id, index - 1)">{{ t('guide.previous') }}</a>
            <a v-if="index + 1 < lesson.steps.length" class="guide-action guide-action--primary guide-next" :href="stepHref(lesson.id, index + 1)">
              {{ t('guide.next') }}
            </a>
            <a v-else class="guide-action guide-action--primary guide-next" :href="guideHref">{{ t('guide.finish') }}</a>
          </nav>
        </section>
        <section v-else class="guide-all-steps" :aria-label="t('guide.allSteps')">
          <p ref="firstInReading" tabindex="-1">{{ t('guide.readIntro') }}</p>
          <article v-for="(item, position) in lesson.steps" :key="position" class="guide-reading-card">
            <h2 :id="`guide-step-${position + 1}`" tabindex="-1">
              <span class="guide-toc-number">{{ position + 1 }}</span> {{ item.title }}
            </h2>
            <GuideStepCard :step="item" />
            <a class="guide-control" :href="stepHref(lesson.id, position)" :aria-label="`${t('guide.openStep')}: ${item.title}`">
              <Link :size="17" aria-hidden="true" /> {{ t('guide.openStep') }}
            </a>
          </article>
        </section>
      </div>
    </div>

    <ModalDialog v-model="searchOpen" :title="t('guide.searchTitle')">
      <SearchGuide v-if="searchOpen" @select="openSearchResult" />
    </ModalDialog>
    <ModalDialog v-model="indexOpen" :title="t('guide.inThisTutorial')">
      <GuideContents v-if="indexOpen" :entries="contents" :current="index" @select="indexOpen = false" />
    </ModalDialog>
  </article>
</template>
