<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from '@/i18n'

export interface BudgetSlice {
  id: string
  label: string
  percent: number
  color: string
  interactive: boolean
}

const props = defineProps<{ label: string; amount: number; currency: string; slices: BudgetSlice[]; nodeId?: string; parentId?: string }>()
const emit = defineEmits<{ navigate: [id: string] }>()
const { t, money, share } = useI18n()

const top = -Math.PI / 2
const turn = Math.PI * 2
const sectors = computed(() => {
  let start = top
  return props.slices.filter((slice) => slice.percent > 0.0000001).map((slice) => {
    const end = start + (slice.percent / 100) * turn
    const sector = { ...slice, start, end, shape: sectorPath(start, end) }
    start = end
    return sector
  })
})
type PaintedSlice = Pick<BudgetSlice, 'id' | 'color'> & { shape: string }
type PaintedLayer = { slices: PaintedSlice[]; opacity: number }
const morph = ref<{ layers: PaintedLayer[]; amount: number } | null>(null)
let frame = 0

function ease(progress: number): number {
  const step = Math.max(0, Math.min(1, progress))
  return step * step * (3 - 2 * step)
}

watch(() => ({ id: props.nodeId, parent: props.parentId, amount: props.amount, sectors: sectors.value }), (next, previous) => {
  if (next.id === previous.id) {
    if (next.amount !== previous.amount && morph.value) {
      cancelAnimationFrame(frame)
      morph.value = null
    }
    return
  }
  cancelAnimationFrame(frame)
  const interrupted = morph.value
  morph.value = null
  if (!next.id || !previous.id || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

  const ascending = previous.parent === next.id
  const descending = next.parent === previous.id
  const parent = ascending ? next.sectors : previous.sectors
  const focus = parent.findIndex(({ id }) => id === (ascending ? previous.id : next.id))
  const shouldExpand = !interrupted && focus >= 0 && (ascending || descending)
  const ordered = shouldExpand ? [...parent.slice(focus), ...parent.slice(0, focus)] : []
  const outgoing = interrupted
    ? [...interrupted.layers].reverse().find((layer) => layer.opacity >= 0.5)?.slices ?? previous.sectors
    : previous.sectors
  const before = interrupted?.amount ?? previous.amount
  const duration = shouldExpand ? 540 : 330
  let started: number | null = null
  function draw(now: number): void {
    started ??= now
    const progress = Math.min(1, (now - started) / duration)
    if (progress >= 1) {
      morph.value = null
      return
    }
    const layers: PaintedLayer[] = []
    if (shouldExpand) {
      const mix = ascending ? 1 - ease((progress - 0.28) / 0.72) : ease(progress / 0.72)
      let start = ordered[0].start
      const slices = ordered.flatMap((sector, index) => {
        const width = (sector.end - sector.start) * (1 - mix) + (index === 0 ? turn * mix : 0)
        if (width <= 0.0000001) return []
        const shape = sectorPath(start, start + width)
        start += width
        return [{ id: sector.id, color: sector.color, shape }]
      })
      layers.push({ slices, opacity: ascending ? 1 : 1 - ease((progress - 0.68) / 0.32) })
      if (ascending) layers.push({ slices: outgoing, opacity: 1 - ease(progress / 0.3) })
    } else {
      layers.push({ slices: outgoing, opacity: 1 - ease(progress) })
    }
    morph.value = { layers, amount: before + (next.amount - before) * ease(progress) }
    frame = requestAnimationFrame(draw)
  }
  draw(performance.now())
})

onBeforeUnmount(() => cancelAnimationFrame(frame))

function sectorPath(start: number, end: number): string {
  if (end - start >= turn - 0.000001) return 'M150 24 A126 126 0 1 1 150 276 A126 126 0 1 1 150 24 Z'
  const point = (angle: number) => [150 + 126 * Math.cos(angle), 150 + 126 * Math.sin(angle)].join(' ')
  return `M150 150 L${point(start)} A126 126 0 ${end - start > Math.PI ? 1 : 0} 1 ${point(end)} Z`
}

function open(slice: BudgetSlice): void {
  if (slice.interactive) emit('navigate', slice.id)
}
</script>

<template>
  <div class="ranked-donut" :class="{ 'ranked-donut-empty': !sectors.length }">
    <svg viewBox="0 0 300 300" role="group" :aria-label="t('budget.chartLabel', { name: label })">
      <circle cx="150" cy="150" r="126" class="donut-track" />
      <g>
        <path v-for="slice in sectors" :key="slice.id" :d="slice.shape" :fill="slice.color"
          :tabindex="slice.interactive ? 0 : undefined" :role="slice.interactive ? 'button' : 'img'"
          :aria-label="t(slice.interactive ? 'budget.sliceOpen' : 'budget.sliceLabel', { project: slice.label, share: share(slice.percent, 2) })"
          :class="{ 'donut-action': slice.interactive }"
          @click="open(slice)" @keydown.enter.prevent="open(slice)" @keydown.space.prevent="open(slice)">
          <title>{{ t('budget.sliceLabel', { project: slice.label, share: share(slice.percent, 2) }) }}</title>
        </path>
      </g>
      <g v-for="(layer, index) in morph?.layers" :key="index" class="donut-morph" :opacity="layer.opacity" aria-hidden="true">
        <path v-for="slice in layer.slices" :key="slice.id" :d="slice.shape" :fill="slice.color" />
      </g>
      <circle cx="150" cy="150" r="86" class="donut-hole" />
    </svg>
    <div class="donut-caption" aria-hidden="true">
      <span>{{ t('budget.levelAmount') }}</span>
      <strong>{{ money(morph ? Math.round(morph.amount) : amount, currency, { minimumFractionDigits: 0, maximumFractionDigits: 2 }) }}</strong>
    </div>
  </div>
</template>
