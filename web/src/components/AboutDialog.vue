<script setup lang="ts">
import { useI18n } from '@/i18n'
import { computed } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import ModalDialog from './ModalDialog.vue'

const { t, number, shortDate } = useI18n()

const open = defineModel<boolean>({ required: true })
const store = useAppStore()
const { health, activeProfile, elections, ballotCount, settings } = storeToRefs(store)

const usage = computed(() => {
  const value = health.value?.storage?.usage
  if (value === null || value === undefined) return t('about.storageUnavailable')
  return number(value / 1024 / 1024, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 2 })
})
const persisted = computed(() => t(health.value?.storage?.persisted ? 'about.storageProtected' : 'about.storageManaged'))
</script>

<template>
  <ModalDialog v-model="open" :title="t('about.title')">
    <div class="prose">
      <p>
        {{ t('about.intro') }}
      </p>
      <p>
        {{ t('about.demoData') }}
      </p>
      <p>
        {{ t('about.privacyTechnology') }}
        <a href="https://github.com/juanelas/paillier-bigint">paillier-bigint</a>.
      </p>
      <dl v-if="activeProfile" class="facts">
        <div>
          <dt>{{ t('about.profile') }}</dt>
          <dd>{{ activeProfile.name }} · {{ activeProfile.email }}</dd>
        </div>
        <div>
          <dt>{{ t('nav.workspace') }}</dt>
          <dd>{{ t('about.elections', { count: elections.length }) }} · {{ t('about.ballots', { count: ballotCount }) }}</dd>
        </div>
        <div>
          <dt>{{ t('about.storage') }}</dt>
          <dd>{{ persisted }} · {{ usage }}</dd>
        </div>
        <div>
          <dt>{{ t('about.lastChange') }}</dt>
          <dd>{{ shortDate(health?.sync.latest_change ?? null) }}</dd>
        </div>
        <div>
          <dt>{{ t('about.typeSafeKey') }}</dt>
          <dd>{{ t(settings.typesafe_api_key ? 'about.keySaved' : 'about.noKey') }}</dd>
        </div>
      </dl>
      <p class="status">
        {{ t('about.trust') }}
      </p>
    </div>
    <div class="dialog-actions">
      <button type="button" class="primary" @click="open = false">{{ t('common.close') }}</button>
    </div>
  </ModalDialog>
</template>
