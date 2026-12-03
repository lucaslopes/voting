<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '@/i18n'
import { guideContent } from '@/lib/guide-content'
import { routeHref } from '@/lib/routes'
import ModalDialog from './ModalDialog.vue'
const { locale, t } = useI18n()
const open = defineModel<boolean>({ required: true })
const content = computed(() => guideContent[locale.value])
</script>
<template>
  <ModalDialog v-model="open" :title="t('nav.help')" wide>
    <p class="guide-lede">{{ content.short }}</p>
    <div class="guide-cards">
      <article><span aria-hidden="true">01</span><h3>{{ content.practice }}</h3><p>{{ content.practiceBody }}</p></article>
      <article><span aria-hidden="true">02</span><h3>{{ content.files }}</h3><p>{{ content.filesBody }}</p></article>
      <article><span aria-hidden="true">03</span><h3>{{ content.network }}</h3><p>{{ content.networkBody }}</p></article>
    </div>
    <div class="dialog-actions guide-actions">
      <button type="button" @click="open = false">{{ t('common.close') }}</button>
      <a class="guide-cta" :href="routeHref('guide')" @click="open = false">{{ content.read }} <span aria-hidden="true">→</span></a>
    </div>
  </ModalDialog>
</template>
