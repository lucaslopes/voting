<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from '@/i18n'
import { routeHref } from '@/lib/routes'
import { guideLessons, type GuideStep } from '@/lib/guide-lessons'

defineProps<{ step: GuideStep }>()
const { locale } = useI18n()
const c = computed(() => guideLessons[locale.value])
const status = ref('')
const links = { home: routeHref('home'), workspace: routeHref('workspace'), syftbox: 'https://syftbox-documentation.openmined.org/get-started', uv: 'https://docs.astral.sh/uv/getting-started/installation/', git: 'https://git-scm.com/downloads' }
async function copy(command: string): Promise<void> {
  try { await navigator.clipboard.writeText(command); status.value = c.value.copied }
  catch { status.value = c.value.copyFailed }
}
</script>

<template>
  <div class="guide-step-card">
    <p>{{ step.body }}</p>
    <a v-if="step.link" class="guide-open-link" :href="links[step.link]" target="_blank" rel="noopener noreferrer">{{ c.open }}: {{ step.link === 'syftbox' ? 'SyftBox' : step.link === 'uv' ? 'uv' : step.link === 'git' ? 'Git' : step.link === 'workspace' ? (locale === 'pt-BR' ? 'Minhas votações' : 'My votes') : 'Common Ground' }} ({{ locale === 'pt-BR' ? 'opcional, abre em outra aba' : 'optional, opens in a new tab' }})</a>
    <p v-if="step.link" class="guide-return">{{ locale === 'pt-BR' ? 'Se abrir, volte a esta aba para continuar o guia.' : 'If you open it, return to this tab to continue the guide.' }}</p>
    <div v-if="step.command" class="guide-command"><pre><code>{{ step.command }}</code></pre><button type="button" @click="copy(step.command)">{{ c.copy }}</button><p role="status">{{ status }}</p></div>
    <div v-if="step.expect" class="guide-expected"><strong>{{ c.expected }}</strong><p>{{ step.expect }}</p></div>
  </div>
</template>
