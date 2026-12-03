<script setup lang="ts">
import { Search, X } from '@lucide/vue'
import { computed, ref, useId } from 'vue'
import { useI18n } from '@/i18n'
import { guideLessons } from '@/lib/guide-lessons'
import { searchGuide } from '@/lib/search-guide'
import '@/guide-search.css'

const emit = defineEmits<{ select: [lessonId: string, stepIndex: number] }>()
const { locale, t } = useI18n()
const inputId = useId()
const input = ref<HTMLInputElement | null>(null)
const query = ref('')
const results = computed(() => searchGuide(guideLessons[locale.value].lessons, query.value))

function clear(): void {
  query.value = ''
  input.value?.focus()
}
</script>

<template>
  <div class="guide-search" role="search">
    <label class="guide-sr-only" :for="inputId">{{ t('guide.searchTitle') }}</label>
    <div class="guide-search-field">
      <Search :size="20" aria-hidden="true" />
      <input :id="inputId" ref="input" v-model="query" type="search" :placeholder="t('guide.searchPlaceholder')" autocomplete="off" autofocus />
      <button v-if="query" type="button" class="guide-search-clear" :aria-label="t('guide.clearSearch')" @click="clear">
        <X :size="18" aria-hidden="true" />
      </button>
    </div>
    <p class="guide-search-status" role="status">{{ query.trim() ? t('guide.searchResults', { count: results.length }) : '' }}</p>
    <p v-if="query.trim() && !results.length" class="guide-search-empty">{{ t('guide.noResults') }}</p>
    <ul v-if="results.length" class="guide-search-results">
      <li v-for="result in results" :key="`${result.lessonId}-${result.stepIndex}`">
        <button type="button" class="guide-search-result" @click="emit('select', result.lessonId, result.stepIndex)">
          <span class="guide-search-location">{{ t('guide.searchLocation', { lesson: result.lessonTitle, step: result.stepIndex + 1 }) }}</span>
          <strong>{{ result.stepTitle }}</strong>
          <span class="guide-search-preview">{{ result.description }}</span>
        </button>
      </li>
    </ul>
  </div>
</template>
