<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, fault, type Message } from '@/i18n/messages'
import { formIssue } from '@/i18n/form'
import { computed, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import ModalDialog from './ModalDialog.vue'

const { t, text } = useI18n()

const open = defineModel<boolean>({ required: true })
const store = useAppStore()
const { settings, jevConfigured } = storeToRefs(store)
const apiKey = ref('')
const timeout = ref(25)
const error = ref<Message | null>(null)
const busy = ref(false)
const showKey = ref(false)

const configured = computed(() => jevConfigured.value)

watch(open, (value) => {
  if (!value) return
  apiKey.value = ''
  timeout.value = settings.value.typesafe_timeout_seconds ?? 25
  error.value = null
  showKey.value = false
})

async function save(event: SubmitEvent): Promise<void> {
  error.value = formIssue(event)
  if (error.value) return
  busy.value = true
  try {
    if (!Number.isFinite(timeout.value) || timeout.value < 5 || timeout.value > 60) {
      throw fault('error.jevTimeoutRange')
    }
    await store.setJevSettings(apiKey.value, timeout.value)
    open.value = false
  } catch (problem) {
    error.value = errorDetail(problem, 'error.saveKey')
  } finally {
    busy.value = false
  }
}

async function clearKey(): Promise<void> {
  busy.value = true
  error.value = null
  try {
    await store.setJevSettings('', timeout.value)
    open.value = false
  } catch (problem) {
    error.value = errorDetail(problem, 'error.clearKey')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ModalDialog v-model="open" :title="t('jev.title')">
    <div class="prose">
      <p>
        {{ t('jev.explain') }}
      </p>
      <p class="status">
        {{ t('jev.storage') }}
      </p>
      <p v-if="configured" class="status success-text">{{ t('jev.saved') }}</p>
    </div>
    <form class="stack" novalidate @submit.prevent="save">
      <label>
        {{ t('jev.apiKey') }}
        <span class="inline-field">
          <input
            v-model="apiKey"
            :type="showKey ? 'text' : 'password'"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('jev.replacePlaceholder')"
          />
          <button type="button" class="small" @click="showKey = !showKey">
            {{ t(showKey ? 'common.hide' : 'common.show') }}
          </button>
        </span>
      </label>
      <label>
        {{ t('jev.timeout') }}
        <input v-model.number="timeout" type="number" min="5" max="60" step="1" />
      </label>
      <p v-if="error" class="error" role="alert">{{ text(error) }}</p>
      <div class="dialog-actions">
        <button v-if="configured" type="button" class="danger" :disabled="busy" @click="clearKey">{{ t('jev.clear') }}</button>
        <button type="button" @click="open = false">{{ t('common.cancel') }}</button>
        <button type="submit" class="primary" :disabled="busy">
          {{ t(busy ? 'common.saving' : 'jev.save') }}
        </button>
      </div>
    </form>
    <p class="status">
      {{ t('jev.docs') }} · <a href="https://docs.typesafe.ai/api" target="_blank" rel="noreferrer">TypeSafe HTTP API</a>
    </p>
  </ModalDialog>
</template>
