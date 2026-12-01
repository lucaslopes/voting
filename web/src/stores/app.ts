import { useI18n } from '@/i18n'
import { errorDetail, fault, msg, type Message } from '@/i18n/messages'
import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'

import type {
  AgoraProposal,
  AgoraSession,
  AgoraSettings,
  AppSettings,
  BudgetPriorities,
  DialogRequest,
  ElectionDraft,
  ElectionSummary,
  HealthStatus,
  ImportPreview,
  Profile,
  VoteDraft,
} from '@/types'
import { MAX_JSON_BYTES } from '@/types'
import { createProfile } from '@/lib/profiles'
import { IndexedDbRepository, clearAllLocalData, onExternalChange, requestPersistence, storageEstimate } from '@/lib/db'
import { VotingService } from '@/lib/elections'
import { copyPriorities, prioritiesFromAllocations } from '@/lib/ranked-budget'
import { downloadJson, readJsonFile } from '@/lib/download'
import { approve, createSession, nextRound, type AgoraOptions, type JevScorer } from '@/lib/agora/agora'
import { scoreCandidates } from '@/lib/agora/jev'

export type ElectionFilter = 'all' | 'rating' | 'budget'
export type DialogKind = 'editor' | 'help' | 'about' | 'profile' | 'sync' | 'confirm-close' | 'jev' | null

interface Notice {
  message: Message
  details: readonly Message[]
  error: boolean
  at: number
}

const repository = new IndexedDbRepository()
const service = new VotingService(repository)
let noticeTimer: ReturnType<typeof setTimeout> | null = null
let unsubscribeExternal: (() => void) | null = null

export const useAppStore = defineStore('app', () => {
  const { locale } = useI18n()
  const ready = ref(false)
  const initializing = ref(false)
  const fatalError = ref<Message | null>(null)
  const profiles = ref<Profile[]>([])
  const activeProfile = ref<Profile | null>(null)
  const settings = ref<AppSettings>({})
  const elections = ref<ElectionSummary[]>([])
  const filter = ref<ElectionFilter>('all')
  const notice = ref<Notice | null>(null)
  const health = ref<HealthStatus | null>(null)
  const busy = ref(false)
  const draftDialog = ref<DialogRequest | null>(null)
  const dialog = ref<DialogKind>(null)
  const closing = ref<ElectionSummary | null>(null)
  const voteDrafts = reactive<Record<string, VoteDraft>>({})
  const suggestedAllocations = reactive<Record<string, Record<string, number>>>({})

  const agoraSession = ref<AgoraSession | null>(null)
  const agoraBusy = ref(false)
  const agoraRunning = ref(false)
  const agoraError = ref<Message | null>(null)
  const agoraNotice = ref<Message | null>(null)

  const filteredElections = computed(() =>
    elections.value.filter((record) => filter.value === 'all' || record.definition.kind === filter.value),
  )
  const openCount = computed(() => elections.value.filter((record) => record.status === 'open').length)
  const ballotCount = computed(() =>
    elections.value.reduce((sum, record) => sum + (record.votes_counted || 0), 0),
  )
  const jevConfigured = computed(() => Boolean(settings.value.typesafe_api_key?.trim()))
  const hasProfiles = computed(() => profiles.value.length > 0)
  const activeProfileEmail = computed(() => activeProfile.value?.email ?? '')

  function showNotice(message: Message, error = false, details: readonly Message[] = []): void {
    notice.value = { message, details, error, at: Date.now() }
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      notice.value = null
      noticeTimer = null
    }, error ? 12_000 : 7_000)
  }

  function clearNotice(): void {
    notice.value = null
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = null
  }

  function setFilter(next: ElectionFilter): void {
    filter.value = next
  }

  function setDialog(next: DialogKind): void {
    dialog.value = next
  }

  function openEditor(request: DialogRequest): void {
    draftDialog.value = request
    dialog.value = 'editor'
  }

  function closeEditor(): void {
    draftDialog.value = null
    if (dialog.value === 'editor') dialog.value = null
  }

  function ensureVoteDraft(record: ElectionSummary): VoteDraft {
    const key = record.id
    const existing = voteDrafts[key]
    if (existing && existing.revision === record.revision) return existing
    const draft: VoteDraft = { revision: record.revision, score: 50, priorities: {} }
    if (record.definition.kind === 'budget' && record.definition.budget) {
      try {
        draft.priorities = prioritiesFromAllocations(record.definition.budget, suggestedAllocations[key])
      } catch {
        // An edited or imported tree may no longer match its local draft suggestions.
        draft.priorities = prioritiesFromAllocations(record.definition.budget)
      }
    }
    voteDrafts[key] = draft
    return draft
  }

  function clearVoteDrafts(): void {
    for (const key of Object.keys(voteDrafts)) delete voteDrafts[key]
  }

  function setScore(record: ElectionSummary, score: number): void {
    ensureVoteDraft(record).score = score
  }

  function setPriorities(record: ElectionSummary, priorities: BudgetPriorities): void {
    ensureVoteDraft(record).priorities = priorities
  }

  async function refreshHealth(): Promise<void> {
    const profile = activeProfile.value
    if (!profile) return
    const storage = await storageEstimate()
    const next = await service.health(profile, storage)
    if (activeProfile.value?.id === profile.id) health.value = next
  }

  async function refresh(): Promise<void> {
    const profile = activeProfile.value
    if (!profile) return
    const catalogue = await service.catalogue(profile)
    if (activeProfile.value?.id !== profile.id) return
    elections.value = catalogue
    for (const record of elections.value) ensureVoteDraft(record)
    void refreshHealth().catch(() => undefined)
  }

  async function initialize(): Promise<void> {
    if (initializing.value) return
    initializing.value = true
    fatalError.value = null
    ready.value = false
    try {
      settings.value = (await repository.getSetting<AppSettings>('app-settings')) ?? {}
      profiles.value = await repository.listProfiles()
      const selected =
        profiles.value.find((profile) => profile.id === settings.value.active_profile_id) ?? profiles.value[0] ?? null
      activeProfile.value = selected
      if (selected && settings.value.active_profile_id !== selected.id) {
        settings.value.active_profile_id = selected.id
        await repository.setSetting('app-settings', settings.value)
      }
      await refresh()
      await restoreAgoraSession()
      registerExternalListener()
      ready.value = true
    } catch (error) {
      fatalError.value = errorDetail(error, 'workspace.unavailable')
    } finally {
      initializing.value = false
    }
  }

  function registerExternalListener(): void {
    if (unsubscribeExternal) return
    unsubscribeExternal = onExternalChange(() => {
      if (!activeProfile.value || busy.value) return
      refresh().catch(() => undefined)
    })
  }

  async function persistSettings(): Promise<void> {
    await repository.setSetting('app-settings', settings.value)
  }

  async function addProfile(name: string, email: string): Promise<void> {
    const profile = createProfile(name, email)
    if (profiles.value.some((item) => item.email.toLowerCase() === profile.email.toLowerCase())) {
      throw fault('error.duplicateEmail')
    }
    const firstProfile = profiles.value.length === 0
    await repository.putProfile(profile)
    profiles.value = await repository.listProfiles()
    await switchProfile(profile.id)
    if (firstProfile) void requestPersistence().catch(() => false)
  }

  async function switchProfile(id: string): Promise<void> {
    const profile = profiles.value.find((item) => item.id === id)
    if (!profile) throw fault('error.profileMissing')
    activeProfile.value = profile
    settings.value.active_profile_id = profile.id
    await persistSettings()
    clearVoteDrafts()
    await refresh()
    showNotice(msg('notice.profileActive', { name: profile.name }))
  }

  async function createElection(
    draft: ElectionDraft,
    suggestions?: Record<string, number>,
  ): Promise<PublishedSummary> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    busy.value = true
    try {
      const record = await service.create(draft, activeProfile.value)
      if (suggestions) suggestedAllocations[record.id] = { ...suggestions }
      await refresh()
      showNotice(msg('notice.voteCreated'))
      return record
    } finally {
      busy.value = false
    }
  }

  async function editElection(id: string, draft: ElectionDraft): Promise<void> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    busy.value = true
    try {
      await service.edit(id, draft, activeProfile.value)
      await refresh()
      showNotice(msg('notice.changesSaved'))
    } finally {
      busy.value = false
    }
  }

  async function vote(record: ElectionSummary): Promise<void> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    const draft = ensureVoteDraft(record)
    busy.value = true
    try {
      await service.vote(
        record.id,
        record.definition.kind === 'rating'
          ? { score: draft.score }
          : { priorities: copyPriorities(draft.priorities) },
        activeProfile.value,
      )
      await refresh()
    } finally {
      busy.value = false
    }
  }

  async function closeElection(record: ElectionSummary): Promise<void> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    busy.value = true
    try {
      const closed = await service.close(record.id, activeProfile.value)
      closing.value = null
      dialog.value = null
      await refresh()
      showNotice(msg(closed.result ? 'notice.voteClosed' : 'notice.closedNoResult'))
    } finally {
      busy.value = false
    }
  }

  async function downloadBackup(record: ElectionSummary): Promise<void> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    const backup = await service.backup(record.id, activeProfile.value)
    downloadJson(backup, `election-backup-${record.id}.json`)
    showNotice(msg('notice.backupSaved'))
  }

  function exportElection(record: ElectionSummary): void {
    const { is_owner: _owner, has_voted: _voted, can_edit: _edit, ...publicRecord } = record
    void _owner
    void _voted
    void _edit
    downloadJson(publicRecord, `decision-${record.id}.json`)
    showNotice(msg('notice.proposalExported'))
  }

  async function shareElection(record: ElectionSummary): Promise<void> {
    const bundle = await service.exportElectionBundle(record.id)
    downloadJson(bundle, `common-ground-${record.id}.json`)
    showNotice(msg('notice.voteExported'))
  }

  async function exportWorkspace(): Promise<void> {
    const bundle = await service.exportBundle()
    downloadJson(bundle, 'common-ground-workspace.json')
    showNotice(msg('notice.workspaceExported', {
      decisions: msg('about.elections', { count: bundle.elections.length }),
      ballots: msg('notice.encryptedBallots', { count: bundle.ballots.length }),
    }))
  }

  async function importWorkspaceFile(file: File): Promise<void> {
    const data = await readJsonFile(file, MAX_JSON_BYTES * 10)
    const result = await service.importBundle(data)
    await refresh()
    showNotice(msg('notice.imported', {
      added: result.elections_added,
      updated: result.elections_updated,
      ballots: result.ballots_added + result.ballots_updated,
    }), false, result.warnings.slice(0, 2))
  }

  async function restoreBackupFile(file: File): Promise<void> {
    if (!activeProfile.value) throw fault('error.profileRequired')
    const data = await readJsonFile(file, MAX_JSON_BYTES * 2)
    await service.restore(data, activeProfile.value)
    await refresh()
    showNotice(msg('notice.restored'))
  }

  async function importDefinitionFile(file: File): Promise<ImportPreview> {
    const data = await readJsonFile(file, MAX_JSON_BYTES)
    return service.previewImport(data, locale.value)
  }

  function openImportPreview(preview: ImportPreview): void {
    openEditor({ kind: 'new', preview })
  }

  function requestClose(record: ElectionSummary): void {
    closing.value = record
    dialog.value = 'confirm-close'
  }

  async function setJevSettings(key: string, timeoutSeconds: number): Promise<void> {
    settings.value.typesafe_api_key = key.trim()
    settings.value.typesafe_timeout_seconds = Math.max(5, Math.min(timeoutSeconds, 60))
    await persistSettings()
    showNotice(msg(settings.value.typesafe_api_key ? 'notice.keySaved' : 'notice.keyCleared'))
  }

  function scorerForJev(): JevScorer | undefined {
    if (!settings.value.typesafe_api_key?.trim()) return undefined
    return (opinion, candidates, ownCritique) =>
      scoreCandidates(
        opinion,
        candidates,
        ownCritique,
        settings.value.typesafe_api_key ?? '',
        settings.value.typesafe_timeout_seconds ?? 25,
      )
  }

  function agoraOptions(): AgoraOptions {
    return { hasKey: jevConfigured.value, scorer: scorerForJev() }
  }

  async function startAgora(agoraSettings: AgoraSettings): Promise<void> {
    agoraError.value = null
    agoraNotice.value = null
    const session = createSession(agoraSettings, agoraOptions())
    await service.saveAgora(session)
    agoraSession.value = session
    try {
      sessionStorage.setItem('common-ground-agora-session', session.id)
    } catch {
      // Storage may be disabled.
    }
    agoraNotice.value = msg('agora.ready')
  }

  async function restoreAgoraSession(): Promise<void> {
    let id: string | null = null
    try {
      id = sessionStorage.getItem('common-ground-agora-session')
    } catch {
      return
    }
    if (!id) return
    try {
      agoraSession.value = await service.loadAgora(id)
    } catch {
      try {
        sessionStorage.removeItem('common-ground-agora-session')
      } catch {
        // Ignore disabled storage.
      }
    }
  }

  async function nextAgora(confirmUncertain = false): Promise<void> {
    if (!agoraSession.value) return
    agoraError.value = null
    agoraBusy.value = true
    try {
      const next = await nextRound(agoraSession.value, confirmUncertain, agoraOptions())
      agoraSession.value = next
      await service.saveAgora(next)
      agoraNotice.value = next.pending
        ? msg('agora.reviewNotice')
        : next.status === 'finished'
          ? msg('agora.finishedNotice', { count: next.rounds.length })
          : msg('agora.roundDone', { number: next.rounds.length })
    } catch (error) {
      agoraError.value = errorDetail(error, 'error.nextAgora')
    } finally {
      agoraBusy.value = false
    }
  }

  async function runAgora(): Promise<void> {
    if (agoraRunning.value) {
      agoraRunning.value = false
      return
    }
    agoraRunning.value = true
    try {
      while (agoraRunning.value && agoraSession.value?.status === 'ready') {
        await nextAgora(false)
        if (agoraError.value || agoraSession.value?.status !== 'ready') break
      }
    } finally {
      agoraRunning.value = false
    }
  }

  async function approveAgora(): Promise<AgoraProposal | null> {
    if (!agoraSession.value) return null
    agoraError.value = null
    agoraBusy.value = true
    try {
      const { proposal, session } = approve(agoraSession.value, locale.value)
      agoraSession.value = session
      await service.saveAgora(session)
      agoraNotice.value = msg('agora.approved')
      openEditor({
        kind: 'new',
        preview: {
          definition: proposal.draft,
          suggested_allocations: proposal.allocations,
          warnings: [proposal.message],
        },
      })
      return proposal
    } catch (error) {
      agoraError.value = errorDetail(error, 'error.approveAgora')
      return null
    } finally {
      agoraBusy.value = false
    }
  }

  async function resetLocalWorkspace(): Promise<void> {
    await clearAllLocalData()
    clearVoteDrafts()
    profiles.value = []
    activeProfile.value = null
    elections.value = []
    health.value = null
    settings.value = {}
    agoraSession.value = null
    ready.value = true
    dialog.value = null
    try {
      sessionStorage.removeItem('common-ground-agora-session')
    } catch {
      // Ignore disabled storage.
    }
    showNotice(msg('notice.workspaceDeleted'))
  }

  return {
    ready,
    initializing,
    fatalError,
    profiles,
    activeProfile,
    activeProfileEmail,
    settings,
    elections,
    filteredElections,
    filter,
    notice,
    health,
    busy,
    draftDialog,
    dialog,
    closing,
    voteDrafts,
    openCount,
    ballotCount,
    jevConfigured,
    hasProfiles,
    agoraSession,
    agoraBusy,
    agoraRunning,
    agoraError,
    agoraNotice,
    initialize,
    refresh,
    refreshHealth,
    showNotice,
    clearNotice,
    setFilter,
    setDialog,
    openEditor,
    closeEditor,
    ensureVoteDraft,
    setScore,
    setPriorities,
    addProfile,
    switchProfile,
    createElection,
    editElection,
    vote,
    closeElection,
    downloadBackup,
    exportElection,
    shareElection,
    exportWorkspace,
    importWorkspaceFile,
    restoreBackupFile,
    importDefinitionFile,
    openImportPreview,
    requestClose,
    setJevSettings,
    startAgora,
    nextAgora,
    runAgora,
    approveAgora,
    resetLocalWorkspace,
  }
})

type PublishedSummary = Awaited<ReturnType<VotingService['create']>>
