<script setup lang="ts">
import { useI18n } from '@/i18n'
import ModalDialog from './ModalDialog.vue'

const { t } = useI18n()

const open = defineModel<boolean>({ required: true })
const installCommands = [
  'mkdir -p "$HOME/Code/common-ground-install"',
  'git clone --branch gh-pages --single-branch https://github.com/lucaslopes/voting.git "$HOME/Code/common-ground-install/syftbox-voting"',
  'syftbox app install "$HOME/Code/common-ground-install/syftbox-voting"',
  'syftbox app list',
].join('\n')
</script>

<template>
  <ModalDialog v-model="open" :title="t('nav.help')" wide>
    <div class="prose syftbox-tutorial">
      <h3>{{ t('help.networkTitle') }}</h3>
      <p>{{ t('help.networkIntro') }}</p>
      <ol>
        <li>
          <h4>{{ t('help.clientTitle') }}</h4>
          <p>{{ t('help.clientBody') }}</p>
          <p><a href="https://syftbox-documentation.openmined.org/get-started">{{ t('help.clientGuide') }}</a> ·
            <a href="https://docs.astral.sh/uv/getting-started/installation/">{{ t('help.uvGuide') }}</a></p>
        </li>
        <li>
          <h4>{{ t('help.installTitle') }}</h4>
          <p>{{ t('help.installBody') }}</p>
          <pre><code>{{ installCommands }}</code></pre>
        </li>
        <li>
          <h4>{{ t('help.openTitle') }}</h4>
          <p>{{ t('help.openBody') }}</p>
        </li>
        <li>
          <h4>{{ t('help.voteTitle') }}</h4>
          <p>{{ t('help.voteBody') }}</p>
        </li>
      </ol>
      <h3>{{ t('help.browserTitle') }}</h3>
      <p>{{ t('help.browserBody') }}</p>
    </div>
    <div class="dialog-actions">
      <button type="button" class="primary" @click="open = false">{{ t('common.understood') }}</button>
    </div>
  </ModalDialog>
</template>
