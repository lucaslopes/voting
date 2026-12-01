<script setup lang="ts">
import { useI18n } from '@/i18n'
import { errorDetail, type Message } from '@/i18n/messages'
import { formIssue } from '@/i18n/form'
import { ref, watch } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import { profileInitials } from '@/lib/profiles'
import ModalDialog from './ModalDialog.vue'

const { t, text } = useI18n()

const open = defineModel<boolean>({ required: true })
defineProps<{ requiredForAction: boolean }>()
const emit = defineEmits<{ selected: [] }>()
const store = useAppStore()
const { profiles, activeProfile } = storeToRefs(store)
const name = ref('')
const email = ref('')
const error = ref<Message | null>(null)
const busy = ref(false)

watch(open, (value) => {
  if (value) {
    name.value = ''
    email.value = ''
    error.value = null
  }
})

async function useProfile(id: string): Promise<void> {
  busy.value = true
  error.value = null
  try {
    await store.switchProfile(id)
    emit('selected')
    open.value = false
  } catch (problem) {
    error.value = errorDetail(problem, 'error.switchProfile')
  } finally {
    busy.value = false
  }
}

async function add(event: SubmitEvent): Promise<void> {
  error.value = formIssue(event)
  if (error.value) return
  busy.value = true
  try {
    await store.addProfile(name.value, email.value)
    emit('selected')
    open.value = false
  } catch (problem) {
    error.value = errorDetail(problem, 'error.saveProfile')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ModalDialog v-model="open" :title="t(requiredForAction ? 'profile.createFirst' : 'profile.title')">
    <div class="prose">
      <p>{{ t('profile.explain') }}</p>
    </div>

    <ul v-if="profiles.length" class="profile-list">
      <li v-for="profile in profiles" :key="profile.id" :class="{ active: profile.id === activeProfile?.id }">
        <span class="avatar" :style="{ backgroundColor: profile.color }">{{ profileInitials(profile) }}</span>
        <span class="profile-copy">
          <strong>{{ profile.name }}</strong>
          <small>{{ profile.email }}</small>
        </span>
        <button
          v-if="profile.id !== activeProfile?.id"
          type="button"
          :disabled="busy"
          @click="useProfile(profile.id)"
        >
          {{ t('profile.use') }}
        </button>
        <span v-else class="badge">{{ t('profile.active') }}</span>
      </li>
    </ul>

    <form class="stack" novalidate @submit.prevent="add">
      <h3 v-if="profiles.length">{{ t('profile.add') }}</h3>
      <div class="columns">
        <label>
          {{ t('profile.name') }}
          <input v-model="name" maxlength="80" required autocomplete="name" :placeholder="t('profile.nameExample')" />
        </label>
        <label>
          {{ t('profile.email') }}
          <input v-model="email" type="email" maxlength="254" required autocomplete="email" :placeholder="t('profile.emailExample')" />
        </label>
      </div>
      <p v-if="error" class="error" role="alert">{{ text(error) }}</p>
      <div class="dialog-actions">
        <button type="button" @click="open = false">{{ t('common.cancel') }}</button>
        <button type="submit" class="primary" :disabled="busy">
          {{ t(busy ? 'profile.saving' : requiredForAction ? 'profile.continue' : 'profile.save') }}
        </button>
      </div>
    </form>
  </ModalDialog>
</template>
