<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, type Message } from '@/i18n/messages'
import { computed, ref } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import ModalDialog from './ModalDialog.vue'

const { t, text } = useI18n()

const store = useAppStore()
const { closing, dialog } = storeToRefs(store)
const busy = ref(false)
const error = ref<Message | null>(null)

const open = computed({
  get: () => dialog.value === 'confirm-close' && closing.value !== null,
  set: (value: boolean) => {
    if (!value) {
      dialog.value = null
      closing.value = null
    }
  },
})

async function confirm(): Promise<void> {
  if (!closing.value) return
  busy.value = true
  error.value = null
  try {
    await store.closeElection(closing.value)
  } catch (problem) {
    error.value = errorDetail(problem, 'error.closeVote')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ModalDialog v-model="open" :title="t('vote.closeQuestion')">
    <div class="prose">
      <p v-if="closing">
        <strong>{{ closing.definition.question }}</strong><br />
        {{ t('vote.closeCount', { count: closing.votes_counted }) }}
      </p>
      <p v-if="closing && closing.votes_counted < 3" class="warning-text">
        {{ t('vote.closeThreshold') }}
      </p>
      <p>
        {{ t('vote.closeExplain') }}
      </p>
      <p v-if="error" class="error" role="alert">{{ text(error) }}</p>
    </div>
    <div class="dialog-actions">
      <button type="button" @click="open = false">{{ t('vote.keepOpen') }}</button>
      <button type="button" class="primary" :disabled="busy" @click="confirm">
        {{ t(busy ? 'vote.counting' : 'vote.close') }}
      </button>
    </div>
  </ModalDialog>
</template>
