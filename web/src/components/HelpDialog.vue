<script setup lang="ts">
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
        <p v-if="locale === 'pt-BR'"><strong>Quer treinar?</strong> Experimente uma votação de exemplo. Seu voto de teste não é enviado ao bairro.</p>
        <p v-else><strong>Want to practice?</strong> Try an example. Your practice vote is not sent to your community.</p>
        <p v-if="locale === 'pt-BR'"><strong>Recebeu uma votação?</strong> Veja como abrir o arquivo, votar e enviar sua resposta de volta.</p>
        <p v-else><strong>Received a vote?</strong> Learn how to open the file, vote and send your answer back.</p>
        <p v-if="locale === 'pt-BR'"><strong>Vai usar o SyftBox?</strong> Veja como preparar o computador e participar pela rede.</p>
        <p v-else><strong>Using SyftBox?</strong> Learn how to prepare your computer and participate over the network.</p>
      </div>
    </div>
    <div class="dialog-actions guide-actions">
      <button type="button" @click="open = false">{{ t('common.close') }}</button>
      <a class="guide-cta" :href="routeHref('guide')" @click="open = false">{{ locale === 'pt-BR' ? 'Ver o passo a passo' : 'See the step-by-step guide' }}</a>
    </div>
  </ModalDialog>
</template>
