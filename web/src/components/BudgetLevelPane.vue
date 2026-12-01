<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{ level: string }>()
const pane = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
let resize: Animation | null = null

watch(() => props.level, async () => {
  const element = pane.value
  if (!element || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const from = element.getBoundingClientRect().height
  resize?.cancel()
  await nextTick()
  if (!content.value || pane.value !== element) return
  const to = content.value.offsetHeight
  if (Math.abs(from - to) < 1) return
  resize = element.animate(
    { height: [`${from}px`, `${to}px`] },
    { duration: 340, easing: 'cubic-bezier(.25,.75,.2,1)' },
  )
})

function retire(element: Element): void {
  if (element instanceof HTMLElement) element.inert = true
  element.setAttribute('aria-hidden', 'true')
}

onBeforeUnmount(() => resize?.cancel())
</script>

<template>
  <div ref="pane" class="budget-level-pane">
    <Transition name="budget-level" @before-leave="retire">
      <div :key="level" ref="content" class="budget-level-content">
        <slot />
      </div>
    </Transition>
  </div>
</template>
