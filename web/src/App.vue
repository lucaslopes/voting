<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref } from 'vue'
import { storeToRefs } from 'pinia'

import { useAppStore } from '@/stores/app'
import { usePwa } from '@/composables/usePwa'
import { pickFile } from '@/lib/download'
import { useI18n } from '@/i18n'
import { locales, supportedLocales } from '@/i18n/catalogs'
import { errorDetail } from '@/i18n/messages'
import { persistDemoBallot, readDemoBallots, type DemoBallot } from '@/lib/demo'
import { readRoute, routeHref } from '@/lib/routes'
import DemoLanding from '@/components/DemoLanding.vue'
import DemoBallotView from '@/components/DemoBallot.vue'
import WorkspaceView from '@/components/WorkspaceView.vue'
import ElectionEditorDialog from '@/components/ElectionEditorDialog.vue'
import HelpDialog from '@/components/HelpDialog.vue'
import GuidePage from '@/components/GuidePage.vue'
import AboutDialog from '@/components/AboutDialog.vue'
import ProfileDialog from '@/components/ProfileDialog.vue'
import SyncDialog from '@/components/SyncDialog.vue'
import JevDialog from '@/components/JevDialog.vue'
import ConfirmCloseDialog from '@/components/ConfirmCloseDialog.vue'
import AgoraPanel from '@/components/AgoraPanel.vue'
import ThemedSelect from '@/components/ThemedSelect.vue'

type ProfileAction = () => void | Promise<unknown>
type FileAction = 'bundle' | 'definition' | 'backup'

function currentRoute() {
  const route = readRoute(location.hash)
  const canonical = routeHref(route.page, route)
  if (location.hash !== canonical) history.replaceState(history.state, '', canonical)
  return route
}

const store = useAppStore()
const { locale, setLocale, t, text } = useI18n()
const languageOptions = supportedLocales.map((code) => ({ value: code, label: locales[code].label, lang: code, dir: locales[code].direction }))
const { ready, initializing, fatalError, activeProfile, elections, notice, draftDialog, dialog } = storeToRefs(store)
const { canInstall, online, needRefresh, offlineReady, install, updateServiceWorker } = usePwa()
const openMinedLogo = `${import.meta.env.BASE_URL}brand/OpenMined-Logo.svg`
const route = ref(currentRoute())
const page = computed(() => route.value.page)
const showDemo = computed(() => page.value === 'home' || page.value === 'rating' || page.value === 'budget')
const main = ref<HTMLElement | null>(null)
const demoBallots = reactive(readDemoBallots())
const profileOpen = ref(false)
const helpOpen = ref(false)
const aboutOpen = ref(false)
const pendingProfileAction = ref<ProfileAction | null>(null)

const editorOpen = computed({
  get: () => dialog.value === 'editor',
  set: (value: boolean) => {
    if (!value) store.closeEditor()
  },
})
const syncDialogOpen = computed({
  get: () => dialog.value === 'sync',
  set: (value: boolean) => {
    if (!value && dialog.value === 'sync') dialog.value = null
  },
})
const jevDialogOpen = computed({
  get: () => dialog.value === 'jev',
  set: (value: boolean) => {
    if (!value && dialog.value === 'jev') dialog.value = null
  },
})

function loadLocalWorkspace(): void {
  if (page.value === 'rating' || page.value === 'budget' || page.value === 'guide') return
  if (!ready.value && !initializing.value && !fatalError.value) void store.initialize()
}

function refreshDemoBallots(): void {
  const stored = readDemoBallots(demoBallots)
  demoBallots.rating = stored.rating
  demoBallots.budget = stored.budget
  demoBallots.budgetTree = stored.budgetTree
}

function onDemoStorage(event: StorageEvent): void {
  if (page.value !== 'home' && page.value !== 'workspace') return
  if (event.key === null || event.key.startsWith('common-ground-demo-')) refreshDemoBallots()
}

async function onNavigation(): Promise<void> {
  const next = currentRoute()
  const changedPage = page.value !== next.page
  if (changedPage) refreshDemoBallots()
  route.value = next
  if (!changedPage) return
  loadLocalWorkspace()
  await nextTick()
  if (next.page === 'workspace' && next.practice && demoBallots[next.practice] !== null) return
  if (next.page === 'workspace' && next.election && elections.value.some(({ id }) => id === next.election)) return
  window.scrollTo(0, 0)
  main.value?.querySelector('h1')?.focus({ preventScroll: true })
}

onMounted(() => {
  loadLocalWorkspace()
  window.addEventListener('hashchange', onNavigation)
  window.addEventListener('storage', onDemoStorage)
})
onUnmounted(() => {
  window.removeEventListener('hashchange', onNavigation)
  window.removeEventListener('storage', onDemoStorage)
})

function saveDemo(ballot: DemoBallot): boolean {
  if (!persistDemoBallot(ballot)) return false
  if (ballot.kind === 'rating') demoBallots.rating = ballot.value
  else {
    demoBallots.budget = ballot.value
    demoBallots.budgetTree = ballot.tree
  }
  return true
}

function withProfile(action: ProfileAction): void {
  if (activeProfile.value) {
    void action()
    return
  }
  pendingProfileAction.value = action
  profileOpen.value = true
}

function changeProfileDialog(open: boolean): void {
  profileOpen.value = open
  if (!open) pendingProfileAction.value = null
}

async function resumeProfileAction(): Promise<void> {
  const action = pendingProfileAction.value
  changeProfileDialog(false)
  await nextTick()
  await action?.()
}

async function importFile(kind: FileAction, fromSync = false): Promise<void> {
  const file = await pickFile()
  if (!file) return
  if (fromSync) syncDialogOpen.value = false
  withProfile(async () => {
    try {
      if (kind === 'bundle') {
        await store.importWorkspaceFile(file)
        store.setFilter('all')
      } else if (kind === 'backup') {
        await store.restoreBackupFile(file)
        store.setFilter('all')
      } else {
        store.openImportPreview(await store.importDefinitionFile(file))
      }
    } catch (error) {
      store.showNotice(errorDetail(error, 'error.openFile'), true)
    }
  })
}

function newDecision(): void {
  withProfile(() => store.openEditor({ kind: 'new' }))
}

function showWorkspace(): void {
  store.setFilter('all')
  location.hash = routeHref('workspace')
}
</script>

<template>
  <div class="app-shell">
    <a href="#main-content" class="skip-link" @click.prevent="main?.focus()">{{ t('nav.skip') }}</a>
    <header class="app-header">
      <div class="app-header-inner">
        <a class="brand" :href="routeHref('home')"><span class="brand-mark" aria-hidden="true">◉</span> Common Ground</a>
        <nav class="app-nav" :aria-label="t('nav.main')">
          <a :href="routeHref('home')" :aria-current="showDemo ? 'page' : undefined">{{ t('nav.demo') }}</a>
          <a :href="routeHref('workspace')" :aria-current="page === 'workspace' ? 'page' : undefined">{{ t('nav.workspace') }}</a>
        </nav>
        <div class="app-header-actions">
          <button type="button" class="link header-help" :aria-label="t('nav.help')" @click="helpOpen = true">
            <span class="header-help-label">{{ t('nav.help') }}</span><span class="header-help-icon" aria-hidden="true">?</span>
          </button>
          <ThemedSelect class="language-select" :model-value="locale" :options="languageOptions"
            :label="t('nav.language')" @update:model-value="setLocale" />
        </div>
      </div>
    </header>

    <main id="main-content" ref="main" tabindex="-1">
      <DemoLanding v-if="page === 'home'" :ballots="demoBallots" />
      <DemoBallotView v-else-if="page === 'rating' || page === 'budget'" :key="page"
        :kind="page" :ballots="demoBallots" :save="saveDemo" />

      <WorkspaceView v-else-if="page === 'workspace'" :demo-ballots="demoBallots" :linked-practice="route.practice"
        :linked-election="route.election" @new-decision="newDecision"
        @import-file="importFile" @profiles="changeProfileDialog(true)" />

      <GuidePage v-else-if="page === 'guide'" />
      <div v-else class="lab-page">
        <a class="back-link" :href="routeHref('home')"><span aria-hidden="true">←</span> {{ t('nav.backDemo') }}</a>
        <h1 tabindex="-1">{{ t('nav.agora') }}</h1>
        <p v-if="initializing || (!ready && !fatalError)" role="status">{{ t('agora.opening') }}</p>
        <AgoraPanel v-else-if="!fatalError" @request-approval="withProfile(store.approveAgora)" />
      </div>

      <div v-if="(page === 'workspace' || page === 'lab') && fatalError" class="workspace-error" role="alert">
        <p>{{ t('workspace.openFailed', { detail: fatalError }) }}</p>
        <button type="button" @click="store.initialize()">{{ t('common.retry') }}</button>
      </div>
      <p v-if="(page === 'workspace' || page === 'lab') && notice" class="app-notice" role="status" :class="{ error: notice.error }">
        {{ [notice.message, ...notice.details].map(text).join(' ') }}
      </p>

      <footer class="app-footer">
        <div class="app-footer-main">
          <div class="app-footer-identity">
            <strong>Common Ground</strong>
            <p>{{ t('footer.prototype') }}</p>
          </div>
          <div class="app-footer-links">
            <a v-if="page !== 'lab'" :href="routeHref('lab')">{{ t('nav.agora') }}</a>
            <button v-if="canInstall" type="button" class="link" @click="install">{{ t('nav.install') }}</button>
            <button v-if="needRefresh" type="button" class="link" @click="updateServiceWorker(true)">{{ t('nav.update') }}</button>
            <button type="button" class="link" @click="aboutOpen = true">{{ t('nav.about') }}</button>
          </div>
        </div>
        <div class="app-footer-details">
          <div class="app-footer-privacy">
            <p>{{ t('footer.browserEncryption') }}</p>
            <p v-if="!online || offlineReady" class="app-footer-offline" role="status">{{ t(online ? 'nav.offlineReady' : 'nav.offline') }}</p>
          </div>
          <div class="app-footer-credit">
            <p>{{ t('footer.networkTechnology') }}</p>
            <div class="app-footer-projects">
              <a href="https://github.com/OpenMined/syftbox">SyftBox</a>
              <a href="https://github.com/OpenMined/fastsyftbox">FastSyftBox</a>
              <a href="https://openmined.org/" class="app-footer-logo">
                <img :src="openMinedLogo" width="110" height="28" alt="OpenMined" />
              </a>
            </div>
          </div>
        </div>
      </footer>
    </main>

    <ProfileDialog :model-value="profileOpen" :required-for-action="Boolean(pendingProfileAction)"
      @update:model-value="changeProfileDialog" @selected="resumeProfileAction" />
    <HelpDialog v-model="helpOpen" />
    <AboutDialog v-model="aboutOpen" />
    <SyncDialog v-model="syncDialogOpen" @import-bundle="importFile('bundle', true)" />
    <JevDialog v-model="jevDialogOpen" />
    <ConfirmCloseDialog />
    <ElectionEditorDialog v-model="editorOpen" :request="draftDialog" @saved="showWorkspace" />

  </div>
</template>
