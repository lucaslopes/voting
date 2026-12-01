<script setup lang="ts" generic="T extends string">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useI18n } from '@/i18n'

const props = defineProps<{
  label: string
  options: readonly { value: T; label: string; lang?: string; dir?: 'ltr' | 'rtl' }[]
  showLabel?: boolean
  disabled?: boolean
}>()
const model = defineModel<T>({ required: true })
const { locale } = useI18n()
const listId = useId()
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const list = ref<HTMLElement | null>(null)
const expanded = ref(false)
const active = ref(-1)
let search = ''
let searchedAt = 0
const selected = computed(() => props.options.findIndex((option) => option.value === model.value))

function position(): void {
  if (!expanded.value || !trigger.value || !list.value) return
  const rect = trigger.value.getBoundingClientRect()
  const width = Math.min(Math.max(rect.width, 192), window.innerWidth - 16)
  const below = window.innerHeight - rect.bottom - 12
  const above = rect.top - 12
  const showAbove = below < Math.min(240, list.value.scrollHeight) && above > below
  const preferred = getComputedStyle(trigger.value).direction === 'rtl' ? rect.right - width : rect.left
  Object.assign(list.value.style, {
    width: `${width}px`,
    maxHeight: `${Math.max(44, Math.min(272, showAbove ? above : below))}px`,
    left: `${Math.min(Math.max(preferred, 8), window.innerWidth - width - 8)}px`,
    top: showAbove ? 'auto' : `${rect.bottom + 6}px`,
    bottom: showAbove ? `${window.innerHeight - rect.top + 6}px` : 'auto',
  })
}

async function open(index = Math.max(0, selected.value)): Promise<void> {
  if (props.disabled || !props.options.length) return
  expanded.value = true
  active.value = index
  await nextTick()
  if (!expanded.value || !list.value) return
  list.value.showPopover?.()
  position()
  showActive()
}

function close(): void {
  if (!expanded.value) return
  expanded.value = false
  list.value?.hidePopover?.()
  search = ''
}

function select(index: number): void {
  const option = props.options[index]
  if (!option) return
  model.value = option.value
  close()
  trigger.value?.focus({ preventScroll: true })
}

function showActive(): void {
  const panel = list.value
  const item = panel?.children[active.value] as HTMLElement | undefined
  if (!panel || !item) return
  if (item.offsetTop < panel.scrollTop) panel.scrollTop = item.offsetTop
  else if (item.offsetTop + item.offsetHeight > panel.scrollTop + panel.clientHeight) {
    panel.scrollTop = item.offsetTop + item.offsetHeight - panel.clientHeight
  }
}

function move(index: number): void {
  active.value = Math.min(Math.max(0, index), props.options.length - 1)
  showActive()
}

function keydown(event: KeyboardEvent): void {
  switch (event.key) {
    case 'ArrowDown': case 'ArrowUp':
      event.preventDefault()
      if (!expanded.value) void open(event.key === 'ArrowUp' && selected.value < 0 ? props.options.length - 1 : undefined)
      else move(active.value + (event.key === 'ArrowDown' ? 1 : -1))
      return
    case 'Home': case 'End':
      event.preventDefault()
      if (!expanded.value) void open(event.key === 'Home' ? 0 : props.options.length - 1)
      else move(event.key === 'Home' ? 0 : props.options.length - 1)
      return
    case 'Enter': case ' ':
      if (!expanded.value) return
      event.preventDefault()
      select(active.value)
      return
    case 'Escape':
      if (!expanded.value) return
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    case 'Tab':
      close()
      return
  }
  if (event.key.length !== 1 || event.altKey || event.metaKey || event.ctrlKey) return
  const now = Date.now()
  search = (now - searchedAt > 600 ? '' : search) + event.key.toLocaleLowerCase(locale.value)
  searchedAt = now
  const index = props.options.findIndex((option) => option.label.toLocaleLowerCase(option.lang ?? locale.value).startsWith(search))
  if (index < 0) return
  event.preventDefault()
  if (expanded.value) move(index)
  else void open(index)
}

function outside(event: PointerEvent): void {
  if (expanded.value && event.target instanceof Node && !root.value?.contains(event.target)) close()
}

onMounted(() => {
  document.addEventListener('pointerdown', outside)
  window.addEventListener('resize', position)
  window.addEventListener('scroll', position, true)
})
onBeforeUnmount(() => {
  close()
  document.removeEventListener('pointerdown', outside)
  window.removeEventListener('resize', position)
  window.removeEventListener('scroll', position, true)
})
watch(() => props.disabled, (disabled) => { if (disabled) close() })
</script>

<template>
  <div ref="root" class="themed-select">
    <span v-if="showLabel" class="select-label">{{ label }}</span>
    <button ref="trigger" type="button" class="select-trigger" role="combobox" :aria-label="label"
      :aria-expanded="expanded" aria-haspopup="listbox" :aria-controls="listId"
      :aria-activedescendant="expanded ? `${listId}-${active}` : undefined" :disabled="disabled"
      @click="expanded ? close() : open()" @keydown="keydown" @blur="close">
      <span class="select-value" :lang="options[selected]?.lang" :dir="options[selected]?.dir">{{ options[selected]?.label }}</span>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none"><path d="m5 8 5 5 5-5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </button>
    <ul :id="listId" ref="list" class="select-options" :class="{ 'select-options-open': expanded }"
      popover="manual" role="listbox" :aria-label="label" @mousedown.prevent>
      <li v-for="(option, index) in options" :id="`${listId}-${index}`" :key="option.value" role="option"
        :lang="option.lang" :dir="option.dir" :aria-selected="selected === index" :class="{ 'option-active': active === index }"
        @pointermove="active = index" @click="select(index)">
        <span>{{ option.label }}</span><span v-if="selected === index" aria-hidden="true">✓</span>
      </li>
    </ul>
  </div>
</template>
