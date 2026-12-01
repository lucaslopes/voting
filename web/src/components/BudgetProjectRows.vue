<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useI18n } from '@/i18n'
import type { BudgetNode } from '@/types'

export interface ProjectRow {
  child: BudgetNode
  id: string
  color: string
  percent: number
  effective: number
  amount: number
  available: number
}

const props = defineProps<{ rows: ProjectRow[]; currency: string; readOnly?: boolean; describedBy?: string; customizable?: boolean }>()
const emit = defineEmits<{ open: [id: string]; slider: [id: string, value: number]; move: [id: string, to: number]; remove: [id: string] }>()
const { t, money, number } = useI18n()
const list = ref<HTMLOListElement | null>(null)
const drag = ref<{ id: string; pointer: number; startX: number; startY: number; to: number; moved: boolean } | null>(null)
const settling = ref<string | null>(null)
const displayedRows = computed(() => {
  const state = drag.value
  if (!state?.moved) return props.rows
  const order = [...props.rows]
  const from = order.findIndex(({ id }) => id === state.id)
  if (from < 0 || from === state.to) return props.rows
  const [row] = order.splice(from, 1)
  order.splice(state.to, 0, row)
  return order
})
const status = ref('')
let frame = 0
let scrollArea: HTMLElement | null = null
let pointer: { x: number; y: number } | null = null
let source: HTMLElement | null = null
let ghost: HTMLElement | null = null
let landing: Animation | null = null
let suppressClick = false

function percent(value: number): string {
  return number(value / 100, { style: 'percent', maximumFractionDigits: 2 })
}

function move(id: string, to: number): void {
  const from = props.rows.findIndex((row) => row.id === id)
  if (from < 0 || to < 0 || to >= props.rows.length || from === to) return
  status.value = t('budget.rankMoved', { project: props.rows[from].child.name, rank: to + 1 })
  emit('move', id, to)
}

function startDrag(event: PointerEvent): void {
  const target = event.target instanceof Element ? event.target : null
  const card = target?.closest<HTMLElement>('.ranked-project')
  const item = card?.parentElement
  const id = item?.dataset.rankId
  if (!card || !id || item.parentElement !== list.value) return
  suppressClick = false
  if (props.readOnly || props.rows.length < 2 || !event.isPrimary || event.button !== 0) return
  const control = target?.closest('input, label, button')
  if (control && !control.matches('.ranked-project-link, .rank-handle')) return
  landing?.cancel()
  const capture = control ?? card
  capture.setPointerCapture(event.pointerId)
  source = card
  drag.value = { id, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, to: props.rows.findIndex((row) => row.id === id), moved: false }
  let ancestor = list.value?.parentElement
  while (ancestor && !(/auto|scroll/.test(getComputedStyle(ancestor).overflowY) && ancestor.scrollHeight > ancestor.clientHeight)) {
    ancestor = ancestor.parentElement
  }
  scrollArea = ancestor ?? document.documentElement
}

function lift(card: HTMLElement): HTMLElement {
  const rect = card.getBoundingClientRect()
  const copy = card.cloneNode(true) as HTMLElement
  copy.classList.add('rank-drag-preview')
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  Object.assign(copy.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px` })
  const container = card.closest('dialog[open]') ?? document.body
  container.appendChild(copy)
  return copy
}

function updateDrag(event: PointerEvent): void {
  const state = drag.value
  if (!state || !source || state.pointer !== event.pointerId) return
  const dx = event.clientX - state.startX
  const dy = event.clientY - state.startY
  if (!state.moved && Math.hypot(dx, dy) < 5) return
  if (!ghost) {
    ghost = lift(source)
    list.value?.setPointerCapture(event.pointerId)
  }
  ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotate(var(--rank-tilt, 1.6deg))`
  state.moved = true
  pointer = { x: event.clientX, y: event.clientY }
  if (!frame) frame = requestAnimationFrame(whileDragging)
}

function findTarget(): void {
  const state = drag.value
  const rows = list.value
  if (!state || !pointer || !ghost || !rows) return
  const rect = rows.getBoundingClientRect()
  if (pointer.x < rect.left - 32 || pointer.x > rect.right + 32) return
  const center = Number.parseFloat(ghost.style.top) + ghost.offsetHeight / 2 + pointer.y - state.startY - rect.top
  const items = Array.from(rows.children).filter((item): item is HTMLElement => item instanceof HTMLElement && !!item.dataset.rankId)
  const index = items.findIndex((item) => item.dataset.rankId === state.id)
  if (index < 0) return
  const midpoint = (item: HTMLElement) => {
    const card = item.firstElementChild
    return item.offsetTop + (card instanceof HTMLElement ? card.offsetHeight : item.offsetHeight) / 2
  }
  let to = index
  while (to > 0 && center <= midpoint(items[to - 1]) + 6) to--
  while (to < items.length - 1 && center >= midpoint(items[to + 1]) - 6) to++
  state.to = to
}

function whileDragging(): void {
  frame = 0
  if (!drag.value || !pointer || !scrollArea) return
  const rect = scrollArea === document.documentElement ? { top: 0, bottom: window.innerHeight } : scrollArea.getBoundingClientRect()
  if (pointer.y < rect.top + 42) scrollArea.scrollTop -= Math.min(12, Math.ceil((rect.top + 42 - pointer.y) / 3))
  else if (pointer.y > rect.bottom - 42) scrollArea.scrollTop += Math.min(12, Math.ceil((pointer.y - rect.bottom + 42) / 3))
  findTarget()
  frame = requestAnimationFrame(whileDragging)
}

function clearDrag(): void {
  ghost?.remove()
  ghost = null
  drag.value = null
  source = null
  pointer = null
  scrollArea = null
  cancelAnimationFrame(frame)
  frame = 0
}

async function finishDrag(event: PointerEvent): Promise<void> {
  const state = drag.value
  if (!state || state.pointer !== event.pointerId) return
  if (state.moved) updateDrag(event)
  findTarget()
  const preview = ghost
  ghost = null
  if (preview) settling.value = state.id
  clearDrag()
  suppressClick = state.moved
  if (state.moved) move(state.id, state.to)
  if (!preview) return
  await nextTick()
  const rows = list.value
  const item = Array.from(rows?.children ?? []).find((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.rankId === state.id)
  const target = item?.firstElementChild?.getBoundingClientRect()
  if (rows && item && target && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const x = target.left - Number.parseFloat(preview.style.left)
    const y = rows.getBoundingClientRect().top + item.offsetTop - Number.parseFloat(preview.style.top)
    const animation = preview.animate(
      [{ transform: preview.style.transform, scale: getComputedStyle(preview).scale }, { transform: `translate3d(${x}px, ${y}px, 0)`, scale: '1' }],
      { duration: 160, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'forwards' },
    )
    landing = animation
    await animation.finished.catch(() => {})
    if (landing === animation) landing = null
  }
  preview.remove()
  if (settling.value === state.id && !landing) settling.value = null
}

function blockDragClick(event: MouseEvent): void {
  if (!suppressClick || !event.detail) return
  suppressClick = false
  event.stopPropagation()
  event.preventDefault()
}

function cancelDrag(event: PointerEvent): void {
  if (drag.value?.pointer !== event.pointerId) return
  if (event.type === 'lostpointercapture' && drag.value.moved && event.target !== list.value) return
  clearDrag()
}

onBeforeUnmount(() => {
  landing?.cancel()
  clearDrag()
})
</script>

<template>
  <p v-if="!readOnly" class="rank-screen-reader" aria-live="polite">{{ status }}</p>
  <ol ref="list" class="ranked-projects" :class="{ 'read-only': readOnly, 'rank-sorting': drag?.moved }"
    @pointerdown="startDrag" @pointermove="updateDrag" @pointerup="finishDrag" @pointercancel="cancelDrag" @lostpointercapture="cancelDrag">
    <TransitionGroup name="rank-order">
      <li v-for="(row, index) in displayedRows" :key="row.id" :data-rank-id="row.id"
        :class="{ 'rank-placeholder': (drag?.moved && drag.id === row.id) || settling === row.id }">
        <div class="ranked-project" :class="{ 'rank-grabbable': !readOnly && rows.length > 1 }" :style="{ '--project-color': row.color }"
          @click.capture="blockDragClick">
          <div class="ranked-project-heading">
            <button v-if="!readOnly && rows.length > 1" type="button" class="rank-handle"
              :aria-label="t('budget.dragRank', { project: row.child.name })" :title="t('budget.dragRank', { project: row.child.name })"
              @keydown.up.prevent="move(row.id, index - 1)" @keydown.down.prevent="move(row.id, index + 1)">
              <span aria-hidden="true">⠿</span>
            </button>
            <span v-if="!readOnly" class="rank-number" :aria-label="t('budget.priorityNumber', { rank: index + 1 })">{{ number(index + 1) }}</span>
            <button type="button" class="ranked-project-link" @click="emit('open', row.id)">
              <span class="project-swatch" aria-hidden="true" />{{ row.child.name }}<span aria-hidden="true">›</span>
            </button>
            <div v-if="!readOnly && rows.length > 1" class="rank-controls">
              <button type="button" :disabled="index === 0" :aria-label="t('budget.raise', { project: row.child.name })" @click="move(row.id, index - 1)">↑</button>
              <button type="button" :disabled="index === rows.length - 1" :aria-label="t('budget.lower', { project: row.child.name })" @click="move(row.id, index + 1)">↓</button>
            </div>
            <button v-if="customizable" type="button" class="budget-remove-slice"
              :aria-label="t('budget.removeSlice', { project: row.child.name })" :title="t('budget.removeSlice', { project: row.child.name })"
              @click="emit('remove', row.id)">
              <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
                <path d="M3 5h14M8 5V3h4v2M5 5l1 12h8l1-12M8 8v5m4-5v5" />
              </svg>
            </button>
          </div>
          <label v-if="!readOnly" class="ranked-slider-label">
            <span>{{ t('budget.sliderValue', { share: percent(row.percent), amount: money(row.available, currency) }) }}</span>
            <input type="range" min="0" max="100" step="0.01" :value="row.percent"
              :aria-label="t('budget.sliderLabel', { project: row.child.name })"
              :aria-valuetext="t('budget.sliderValue', { share: percent(row.percent), amount: money(row.available, currency) })"
              :aria-describedby="describedBy" @input="emit('slider', row.id, ($event.target as HTMLInputElement).valueAsNumber)" />
          </label>
          <p class="ranked-effective"><strong>{{ money(row.amount, currency) }}</strong><span>{{ t('budget.effectiveShare', { share: percent(row.effective) }) }}</span></p>
        </div>
        <slot name="children" :node="row.child" />
      </li>
    </TransitionGroup>
  </ol>
</template>
