<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from '@/i18n'
import type { BudgetNode } from '@/types'

const props = defineProps<{ trail: BudgetNode[] }>()
const emit = defineEmits<{ navigate: [id: string] }>()
const { t } = useI18n()
const crumbs = ref<HTMLElement | null>(null)

watch([crumbs, () => props.trail.at(-1)?.id], ([nav]) => {
  if (nav) nav.scrollLeft = nav.scrollWidth
}, { flush: 'post' })
</script>

<template>
  <nav ref="crumbs" class="budget-crumbs" :aria-label="t('budget.navigation')">
    <template v-for="(node, index) in trail" :key="node.id">
      <span v-if="index" class="budget-crumb-separator" aria-hidden="true">›</span>
      <span v-if="index === trail.length - 1" class="budget-crumb-current" aria-current="location">{{ node.name || t('budget.name') }}</span>
      <button v-else type="button" @click="emit('navigate', node.id)">{{ node.name || t('budget.name') }}</button>
    </template>
  </nav>
</template>
