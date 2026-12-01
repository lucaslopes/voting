<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, type Message } from '@/i18n/messages'
import { nextTick, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import ModalDialog from './ModalDialog.vue'

const { t, text, number } = useI18n()

const open = defineModel<boolean>({ required: true })
defineEmits<{ 'import-bundle': [] }>()
const store = useAppStore()
const { elections, ballotCount } = storeToRefs(store)
const busy = ref(false)
const error = ref<Message | null>(null)
const confirming = ref(false)
const cancelDelete = ref<HTMLButtonElement | null>(null)
const startDelete = ref<HTMLButtonElement | null>(null)

watch(open, (visible) => {
  if (!visible) {
    confirming.value = false
    error.value = null
  }
})

async function askToDelete(): Promise<void> {
  error.value = null
  confirming.value = true
  await nextTick()
  cancelDelete.value?.focus()
}

async function cancelDeletion(): Promise<void> {
  confirming.value = false
  error.value = null
  await nextTick()
  startDelete.value?.focus()
}

async function exportWorkspace(): Promise<void> {
  busy.value = true
  error.value = null
  try {
    await store.exportWorkspace()
  } catch (problem) {
    error.value = errorDetail(problem, 'error.exportWorkspace')
  } finally {
    busy.value = false
  }
}

async function reset(): Promise<void> {
  if (!confirming.value || busy.value) return
  busy.value = true
  error.value = null
  try {
    await store.resetLocalWorkspace()
    open.value = false
  } catch (problem) {
    error.value = errorDetail(problem, 'error.deleteWorkspace')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ModalDialog v-model="open" :title="t('sync.title')" wide>
    <div class="prose">
      <p>{{ t('sync.intro') }}</p>
      <ol class="steps">
        <li>{{ t('sync.stepShare') }}</li>
        <li>{{ t('sync.stepVote') }}</li>
        <li>{{ t('sync.stepCount') }}</li>
      </ol>
      <p class="status">{{ t('sync.backupWarning') }}</p>
    </div>

    <dl class="facts">
      <div>
        <dt>{{ t('workspace.list') }}</dt>
        <dd>{{ number(elections.length) }}</dd>
      </div>
      <div>
        <dt>{{ t('sync.encryptedVotes') }}</dt>
        <dd>{{ number(ballotCount) }}</dd>
      </div>
    </dl>

    <p v-if="error" class="error" role="alert">{{ text(error) }}</p>

    <div v-if="confirming" class="review-panel">
      <p>{{ t('sync.deleteConfirm') }}</p>
      <div class="dialog-actions">
        <button ref="cancelDelete" type="button" :disabled="busy" @click="cancelDeletion">{{ t('common.cancel') }}</button>
        <button type="button" class="danger" :disabled="busy" @click="reset">
          {{ t(busy ? 'common.processing' : 'sync.confirmDelete') }}
        </button>
      </div>
    </div>
    <div v-else class="sync-actions">
      <button type="button" class="primary" :disabled="busy" @click="exportWorkspace">
        {{ t(busy ? 'common.processing' : 'sync.exportAll') }}
      </button>
      <button type="button" :disabled="busy" @click="$emit('import-bundle')">{{ t('sync.importFile') }}</button>
      <button ref="startDelete" type="button" class="danger" :disabled="busy" @click="askToDelete">{{ t('sync.delete') }}</button>
    </div>

    <div class="dialog-actions">
      <button type="button" @click="open = false">{{ t('common.close') }}</button>
    </div>
  </ModalDialog>
</template>
