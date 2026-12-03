<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from '@/i18n'
import { routeHref } from '@/lib/routes'
import { guideLessons } from '@/lib/guide-lessons'

const { locale } = useI18n()
const c = computed(() => guideLessons[locale.value])
const selected = ref<string | null>(null)
const index = ref(0)
const heading = ref<HTMLElement | null>(null)
const copyStatus = ref('')
const lesson = computed(() => c.value.lessons.find((item) => item.id === selected.value))
const step = computed(() => lesson.value?.steps[index.value])
const progress = computed(() => c.value.progress.replace('{current}', String(index.value + 1)).replace('{total}', String(lesson.value?.steps.length ?? 0)))
const links = { home: routeHref('home'), workspace: routeHref('workspace'), syftbox: 'https://syftbox-documentation.openmined.org/get-started', uv: 'https://docs.astral.sh/uv/getting-started/installation/', git: 'https://git-scm.com/downloads' }

async function focusHeading(): Promise<void> {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
  heading.value?.scrollIntoView({ block: 'start', behavior: 'auto' })
}
function choose(id: string | null): void { selected.value = id; index.value = 0; copyStatus.value = ''; void focusHeading() }
function move(amount: number): void { if (!lesson.value) return; index.value = Math.max(0, Math.min(lesson.value.steps.length - 1, index.value + amount)); copyStatus.value = ''; void focusHeading() }
async function copy(command: string): Promise<void> {
  try { await navigator.clipboard.writeText(command); copyStatus.value = c.value.copied }
  catch { copyStatus.value = c.value.copyFailed }
}
</script>
<template>
  <article class="guide-page guide-friendly">
    <a class="back-link" :href="routeHref('home')">{{ locale === 'pt-BR' ? 'Voltar ao início' : 'Back to home' }}</a>
    <template v-if="!lesson">
      <header class="guide-hero"><p class="guide-eyebrow">COMMON GROUND</p><h1 ref="heading" tabindex="-1">{{ c.welcome }}</h1><p>{{ c.lead }}</p></header>
      <section aria-labelledby="choose-guide"><h2 id="choose-guide">{{ c.choose }}</h2>
        <div class="guide-paths"><article v-for="item in c.lessons" :key="item.id" class="guide-path">
          <h3>{{ item.title }}</h3><p>{{ item.intro }}</p><button type="button" class="guide-path-button" @click="choose(item.id)">{{ c.start }}<span class="sr-only">: {{ item.title }}</span></button>
        </article></div>
      </section>
      <section class="guide-overview" :aria-label="locale === 'pt-BR' ? 'Como a votação acontece' : 'How a vote happens'">
        <h2>{{ locale === 'pt-BR' ? 'Como uma votação por arquivo acontece' : 'How a vote by file happens' }}</h2>
        <p>{{ locale === 'pt-BR' ? 'Cada pessoa faz sua parte. O arquivo leva a votação de uma pessoa para outra.' : 'Each person does their part. The file carries the vote from one person to another.' }}</p>
        <ol class="guide-overview-flow">
          <li>{{ locale === 'pt-BR' ? 'A pessoa que organiza cria a pergunta' : 'The organizer creates the question' }}</li>
          <li>{{ locale === 'pt-BR' ? 'Ela envia o arquivo para você' : 'They send the file to you' }}</li>
          <li>{{ locale === 'pt-BR' ? 'Você abre, vota e devolve o arquivo' : 'You open it, vote and send it back' }}</li>
          <li>{{ locale === 'pt-BR' ? 'A pessoa que organiza reúne os votos' : 'The organizer gathers the votes' }}</li>
        </ol>
        <p>{{ locale === 'pt-BR' ? 'No caminho SyftBox, cada pessoa usa o app instalado e o programa ajuda a levar as informações pela rede.' : 'With SyftBox, each person uses the installed app, and the program helps carry information across the network.' }}</p>
      </section>
      <p class="guide-help">{{ c.help }}</p>
    </template>
    <template v-else-if="step">
      <div class="guide-lesson-head"><button type="button" class="guide-menu-button" @click="choose(null)">{{ c.menu }}</button>
        <p class="guide-eyebrow">{{ lesson.title }}</p><h1 ref="heading" tabindex="-1">{{ step.title }}</h1>
        <p class="guide-progress">{{ progress }}</p>
      </div>
      <section class="guide-step-card" aria-live="polite">
        <p>{{ step.body }}</p>
        <a v-if="step.link" class="guide-open-link" :href="links[step.link]" target="_blank" rel="noopener noreferrer">{{ c.open }}: {{ step.link === 'syftbox' ? 'SyftBox' : step.link === 'uv' ? 'uv' : step.link === 'git' ? 'Git' : step.link === 'workspace' ? (locale === 'pt-BR' ? 'Minhas votações' : 'My votes') : 'Common Ground' }} ({{ locale === 'pt-BR' ? 'abre em outra aba' : 'opens in a new tab' }})</a><p v-if="step.link" class="guide-return">{{ locale === 'pt-BR' ? 'Depois, volte a esta aba para continuar neste passo.' : 'Then return to this tab to continue this step.' }}</p>
        <div v-if="step.command" class="guide-command"><pre><code>{{ step.command }}</code></pre><button type="button" @click="copy(step.command)">{{ c.copy }}</button><p role="status">{{ copyStatus }}</p></div>
        <div v-if="step.expect" class="guide-expected"><strong>{{ c.expected }}</strong><p>{{ step.expect }}</p></div>
      </section>
      <nav class="guide-pagination" :aria-label="locale === 'pt-BR' ? 'Navegação dos passos' : 'Step navigation'">
        <button type="button" :disabled="index === 0" @click="move(-1)">{{ c.previous }}</button>
        <button v-if="index < lesson.steps.length - 1" type="button" class="guide-next" @click="move(1)">{{ c.next }}</button>
        <button v-else type="button" class="guide-next" @click="choose(null)">{{ c.finish }}</button>
      </nav>
      <p class="guide-help">{{ c.help }}</p>
    </template>
  </article>
</template>
