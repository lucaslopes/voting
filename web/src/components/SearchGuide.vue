<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { useI18n } from '@/i18n'
import { guideLessons } from '@/lib/guide-lessons'
import { searchGuide } from '@/lib/search-guide'
import '@/guide-search.css'

const emit = defineEmits<{ select: [lessonId: string, stepIndex: number] }>()
const { locale } = useI18n()
const inputId = useId()
const query = ref('')
const results = computed(() => searchGuide(guideLessons[locale.value].lessons, query.value))
const isPortuguese = computed(() => locale.value === 'pt-BR')
const status = computed(() => {
  if (!query.value.trim()) return ''
  const count = results.value.length
  if (isPortuguese.value) return count === 1 ? '1 passo encontrado' : `${count} passos encontrados`
  return count === 1 ? '1 step found' : `${count} steps found`
})
</script>

<template>
  <section class="guide-search" :aria-labelledby="`${inputId}-title`">
    <h2 :id="`${inputId}-title`">{{ isPortuguese ? 'Procurar no guia' : 'Search the guide' }}</h2>
    <p>{{ isPortuguese ? 'Digite uma ou mais palavras para encontrar um passo.' : 'Type one or more words to find a step.' }}</p>
    <label :for="inputId">{{ isPortuguese ? 'O que você procura?' : 'What are you looking for?' }}</label>
    <div class="guide-search-field">
      <input :id="inputId" v-model="query" type="search" :placeholder="isPortuguese ? 'Ex.: receber voto, instalar, senha' : 'E.g. receive a vote, install, password'" autocomplete="off" />
      <button v-if="query" type="button" class="guide-search-clear" @click="query = ''">{{ isPortuguese ? 'Limpar' : 'Clear' }}</button>
    </div>
    <p class="guide-search-status" role="status">{{ status }}</p>
    <p v-if="query.trim() && !results.length" class="guide-search-empty">{{ isPortuguese ? 'Não encontramos essa palavra. Tente outra forma de dizer ou procure apenas uma palavra.' : 'We could not find that phrase. Try different words or search for just one word.' }}</p>
    <ul v-if="results.length" class="guide-search-results">
      <li v-for="result in results" :key="`${result.lessonId}-${result.stepIndex}`">
        <button type="button" class="guide-search-result" @click="emit('select', result.lessonId, result.stepIndex)">
          <span class="guide-search-location">{{ result.lessonTitle }} · {{ isPortuguese ? 'Passo' : 'Step' }} {{ result.stepIndex + 1 }}</span>
          <strong>{{ result.stepTitle }}</strong>
          <span>{{ result.description }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>
