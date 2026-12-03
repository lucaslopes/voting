<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '@/i18n'
import { routeHref } from '@/lib/routes'
import { guideContent } from '@/lib/guide-content'
const { locale } = useI18n()
const c = computed(() => guideContent[locale.value])
const lanes = computed(() => [c.value.organizer, 'SyftBox', c.value.participant, 'SyftBox', 'SyftBox', c.value.organizer])
function goToSection(id: string): void {
  document.getElementById(id)?.focus({ preventScroll: true })
  document.getElementById(id)?.scrollIntoView({ behavior: 'auto', block: 'start' })
}
const commands = `mkdir -p "$HOME/Code/common-ground-install"
git clone https://github.com/lucaslopes/voting.git "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app install "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app list`
</script>
<template>
  <article class="guide-page">
    <a class="back-link" :href="routeHref('home')">← {{ c.back }}</a>
    <header class="guide-hero"><p class="guide-eyebrow">{{ c.eyebrow }}</p><h1 tabindex="-1">{{ c.title }}</h1><p>{{ c.intro }}</p></header>
    <section><h2>{{ c.choose }}</h2><div class="guide-cards">
      <article><span aria-hidden="true">01</span><h3>{{ c.practice }}</h3><p>{{ c.practiceBody }}</p><button type="button" class="guide-section-link" @click="goToSection('guide-browser')">{{ c.browser }} →</button></article>
      <article><span aria-hidden="true">02</span><h3>{{ c.files }}</h3><p>{{ c.filesBody }}</p><button type="button" class="guide-section-link" @click="goToSection('guide-browser')">{{ c.browser }} →</button></article>
      <article><span aria-hidden="true">03</span><h3>{{ c.network }}</h3><p>{{ c.networkBody }}</p><button type="button" class="guide-section-link" @click="goToSection('guide-install')">{{ c.install }} →</button></article>
    </div></section>
    <section><h2>{{ c.concepts }}</h2><p>{{ c.conceptsBody }}</p></section>
    <section><h2 id="guide-browser" tabindex="-1">{{ c.browser }}</h2><p>{{ c.browserBody }}</p><p class="guide-note">{{ c.browserBackup }}</p></section>
    <section><h2 id="guide-install" tabindex="-1">{{ c.install }}</h2><p>{{ c.installIntro }}</p><p><a href="https://syftbox-documentation.openmined.org/get-started">{{ c.official }}</a> · <a href="https://docs.astral.sh/uv/getting-started/installation/">{{ c.uv }}</a></p>
      <ol class="guide-steps"><li v-for="step in c.steps" :key="step">{{ step }}</li></ol>
      <p>{{ c.commandsNote }}</p><pre class="guide-code"><code>{{ commands }}</code></pre><p>{{ c.port }}</p>
      <a href="https://github.com/lucaslopes/voting#readme">{{ c.repo }} ↗</a>
    </section>
    <section><h2>{{ c.journey }}</h2><p>{{ c.journeyIntro }}</p><ol class="guide-flow"><li v-for="(step, index) in c.flow" :key="step"><span class="guide-lane">{{ lanes[index] }}</span><span>{{ step }}</span></li></ol>
      <div class="guide-columns"><div><h3>{{ c.organizer }}</h3><p>{{ c.organizerBody }}</p></div><div><h3>{{ c.participant }}</h3><p>{{ c.participantBody }}</p></div></div>
    </section>
    <section><h2>{{ c.architecture }}</h2><div class="guide-architecture"><p>{{ c.architectureWeb }}</p><p>{{ c.architectureApp }}</p></div></section>
    <section><h2>{{ c.privacy }}</h2><p>{{ c.privacyBody }}</p><p class="guide-note">{{ c.backup }}</p></section>
    <section><h2>{{ c.trouble }}</h2><ul><li v-for="problem in c.problems" :key="problem">{{ problem }}</li></ul><p>{{ c.limits }}</p></section>
  </article>
</template>
