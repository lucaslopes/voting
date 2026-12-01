<script setup lang="ts">
import { useI18n } from '@/i18n'
import { onMounted, ref, useId, watch } from 'vue'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    modelValue: boolean
    title?: string
    wide?: boolean
    persistent?: boolean
    hideClose?: boolean
  }>(),
  { title: '', wide: false, persistent: false, hideClose: false },
)

const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const titleId = useId()

function open(): void {
  if (!dialog.value) return
  if (props.modelValue && !dialog.value.open) dialog.value.showModal()
  if (!props.modelValue && dialog.value.open) dialog.value.close()
}

watch(() => props.modelValue, open, { flush: 'post' })
onMounted(open)

function close(): void {
  emit('update:modelValue', false)
}

function onCancel(event: Event): void {
  if (props.persistent) event.preventDefault()
}

function onBackdrop(event: MouseEvent): void {
  if (props.persistent) return
  if (event.target === dialog.value) close()
}
</script>

<template>
  <dialog ref="dialog" class="modal" :class="{ wide }" :aria-labelledby="titleId" @close="close" @cancel="onCancel" @click="onBackdrop">
    <div class="modal-card" @click.stop>
      <div class="dialog-title">
        <h2 :id="titleId">{{ title }}</h2>
        <button v-if="!hideClose" type="button" class="icon" :aria-label="t('common.close')" @click="close">✕</button>
      </div>
      <slot />
    </div>
  </dialog>
</template>
