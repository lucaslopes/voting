<script setup lang="ts">
import { useI18n } from '@/i18n'

defineProps<{
  entries: { title: string; href: string }[]
  current: number
}>()
defineEmits<{ select: [] }>()
const { t } = useI18n()
</script>

<template>
  <nav class="guide-toc" :aria-label="t('guide.inThisTutorial')">
    <ol>
      <li v-for="(entry, position) in entries" :key="entry.href">
        <a :href="entry.href" :aria-current="position === current ? 'step' : undefined" @click="$emit('select')">
          <span class="guide-toc-number" aria-hidden="true">{{ position + 1 }}</span>
          {{ entry.title }}
        </a>
      </li>
    </ol>
  </nav>
</template>
