import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { BudgetNode, Identifier } from '@/types'
import { treeIndex } from '@/lib/budget'
import { readRoute, routeHref } from '@/lib/routes'

export function useBudgetNavigation(tree: () => BudgetNode, address?: () => string | undefined) {
  const path = ref<Identifier[]>([])
  const index = computed(() => treeIndex(tree()))
  const trail = computed(() => {
    const root = tree()
    const nodes = [root]
    for (const id of path.value) {
      if (id === root.id) continue
      const child = nodes[nodes.length - 1].children.find((item) => item.id === id)
      if (!child) break
      nodes.push(child)
    }
    return nodes
  })
  const current = computed(() => trail.value[trail.value.length - 1])

  function select(id: Identifier): void {
    let node = index.value.nodes.get(id)
    if (!node) return
    const next = [node.id]
    while ((node = index.value.parents.get(node.id))) next.unshift(node.id)
    path.value = next
  }

  function sync(): void {
    const key = address?.()
    if (!key) return
    const route = readRoute(location.hash)
    const belongs = key === 'demo'
      ? route.page === 'budget'
      : route.page === 'workspace' && route.election === key
    const id = belongs ? route.level : null
    select(id && index.value.nodes.has(id) ? id : tree().id)
  }

  function goTo(id: Identifier): void {
    if (!index.value.nodes.has(id)) return
    select(id)
    const key = address?.()
    if (!key) return
    const level = id !== tree().id ? id : null
    const hash = key === 'demo'
      ? routeHref('budget', { level })
      : routeHref('workspace', { election: key, level })
    if (location.hash !== hash) {
      const oldURL = location.href
      history.pushState(history.state, '', hash)
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }))
    }
  }

  if (address) {
    sync()
    watch(tree, sync)
    onMounted(() => window.addEventListener('hashchange', sync))
    onUnmounted(() => window.removeEventListener('hashchange', sync))
  }

  function back(): void {
    if (trail.value.length > 1) goTo(trail.value[trail.value.length - 2].id)
  }

  return { trail, current, goTo, back }
}
