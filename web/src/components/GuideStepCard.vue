<script setup lang="ts">
import { AppWindow, CircleCheck, Copy } from '@lucide/vue'
import { ref, useId } from 'vue'
import { useI18n } from '@/i18n'
import { routeHref } from '@/lib/routes'
import type { GuideStep } from '@/lib/guide-lessons'

defineProps<{ step: GuideStep }>()
const { t } = useI18n()
const status = ref<'copied' | 'failed' | null>(null)
const tabNoteId = useId()
const links = {
  home: { href: routeHref('home'), label: 'guide.openExamples' },
  workspace: { href: routeHref('workspace'), label: 'guide.openWorkspace' },
  syftbox: { href: 'https://syftbox-documentation.openmined.org/get-started', label: 'guide.openSyftBox' },
  uv: { href: 'https://docs.astral.sh/uv/getting-started/installation/', label: 'guide.openUv' },
  git: { href: 'https://git-scm.com/downloads', label: 'guide.openGit' },
} as const

async function copyCommand(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command)
    status.value = 'copied'
  } catch {
    status.value = 'failed'
  }
}
</script>

<template>
  <div class="guide-step-card">
    <p>{{ step.body }}</p>
    <div v-if="step.link" class="guide-optional">
      <a class="guide-action guide-open-link" :href="links[step.link].href" :aria-describedby="tabNoteId" target="_blank" rel="noopener noreferrer">
        <AppWindow :size="18" aria-hidden="true" /> {{ t(links[step.link].label) }}
      </a>
      <small :id="tabNoteId">{{ t('guide.optionalTab') }}</small>
    </div>
    <div v-if="step.command" class="guide-command">
      <pre><code>{{ step.command }}</code></pre>
      <button type="button" class="guide-action" @click="copyCommand(step.command)">
        <Copy :size="17" aria-hidden="true" /> {{ t('guide.copyCommand') }}
      </button>
      <p role="status">{{ status ? t(status === 'copied' ? 'guide.commandCopied' : 'guide.commandCopyFailed') : '' }}</p>
    </div>
    <div v-if="step.expect" class="guide-expected">
      <CircleCheck :size="21" aria-hidden="true" />
      <div><strong>{{ t('guide.expected') }}</strong><p>{{ step.expect }}</p></div>
    </div>
  </div>
</template>
