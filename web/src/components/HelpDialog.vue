<script setup lang="ts">
import { Bike, BookOpen, FileDown, Network } from '@lucide/vue'
import { useI18n } from '@/i18n'
import { routeHref } from '@/lib/routes'
import ModalDialog from './ModalDialog.vue'
const { locale, t } = useI18n()
const open = defineModel<boolean>({ required: true })
</script>
<template>
  <ModalDialog v-model="open" :title="t('nav.help')" wide>
    <div class="guide-dialog-friendly">
      <p v-if="locale === 'pt-BR'">Quer votar ou organizar uma votação? Vamos explicar com calma, uma etapa de cada vez.</p>
      <p v-else>Want to vote or organize a vote? We will explain each step, one at a time.</p>
      <div class="guide-dialog-options">
        <p><Bike :size="20" aria-hidden="true" /><span>{{ locale === 'pt-BR' ? 'Experimente um voto de teste' : 'Try a practice vote' }}</span></p>
        <p><FileDown :size="20" aria-hidden="true" /><span>{{ locale === 'pt-BR' ? 'Vote usando um arquivo recebido' : 'Vote using a file you received' }}</span></p>
        <p><Network :size="20" aria-hidden="true" /><span>{{ locale === 'pt-BR' ? 'Prepare seu computador para usar o SyftBox' : 'Set up your computer to use SyftBox' }}</span></p>
      </div>
    </div>
    <div class="dialog-actions guide-actions">
      <button type="button" @click="open = false">{{ t('common.close') }}</button>
      <a class="guide-action guide-action--primary" :href="routeHref('guide')" @click="open = false">
        <BookOpen :size="18" aria-hidden="true" /> {{ locale === 'pt-BR' ? 'Abrir o guia' : 'Open the guide' }}
      </a>
    </div>
  </ModalDialog>
</template>
