import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRegisterSW } from 'virtual:pwa-register/vue'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

export function usePwa() {
  const installEvent = ref<BeforeInstallPromptEvent | null>(null)
  const installed = ref(false)
  const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine)
  const { needRefresh, offlineReady, updateServiceWorker } = useRegisterSW({
    immediate: true,
  })

  const canInstall = computed(() => installEvent.value !== null && !installed.value)

  function onInstallPrompt(event: Event) {
    event.preventDefault()
    installEvent.value = event as BeforeInstallPromptEvent
  }

  function onInstalled() {
    installed.value = true
    installEvent.value = null
  }

  function onOnline() {
    online.value = true
  }

  function onOffline() {
    online.value = false
  }

  onMounted(() => {
    window.addEventListener('beforeinstallprompt', onInstallPrompt)
    window.addEventListener('appinstalled', onInstalled)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    installed.value = window.matchMedia('(display-mode: standalone)').matches
  })

  onBeforeUnmount(() => {
    window.removeEventListener('beforeinstallprompt', onInstallPrompt)
    window.removeEventListener('appinstalled', onInstalled)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
  })

  async function install(): Promise<void> {
    const event = installEvent.value
    if (!event) return
    await event.prompt()
    const choice = await event.userChoice
    if (choice.outcome === 'accepted') installed.value = true
    installEvent.value = null
  }

  return {
    canInstall,
    installed,
    online,
    needRefresh,
    offlineReady,
    install,
    updateServiceWorker,
  }
}
