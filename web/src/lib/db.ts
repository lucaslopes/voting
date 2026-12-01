import { fault } from '@/i18n/messages'
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb'

import type { AgoraSession, Ballot, ElectionRecord, Profile } from '@/types'

interface CommonGroundDB extends DBSchema {
  profiles: {
    key: string
    value: Profile
    indexes: { 'by-email': string }
  }
  settings: {
    key: string
    value: { key: string; value: unknown }
  }
  elections: {
    key: string
    value: ElectionRecord
    indexes: { 'by-created': string; 'by-creator': string }
  }
  ballots: {
    key: [string, string]
    value: Ballot
    indexes: { 'by-election': string }
  }
  agora: {
    key: string
    value: AgoraSession
  }
}

const DB_NAME = 'common-ground'
const DB_VERSION = 1

/**
 * IndexedDB cannot structured-clone Vue reactive proxies. Everything stored in
 * this database is JSON data, so detach it from the component runtime first.
 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let database: Promise<IDBPDatabase<CommonGroundDB>> | null = null
let channel: BroadcastChannel | null = null

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  channel ??= new BroadcastChannel('common-ground')
  return channel
}

function broadcast(): void {
  getChannel()?.postMessage({ type: 'changed', at: Date.now() })
}

export function onExternalChange(listener: () => void): () => void {
  const active = getChannel()
  if (!active) return () => undefined
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'changed') listener()
  }
  active.addEventListener('message', handler)
  return () => active.removeEventListener('message', handler)
}

export function getDatabase(): Promise<IDBPDatabase<CommonGroundDB>> {
  if (database) return database
  let rejectBlocked: (reason: Error) => void = () => undefined
  const blocked = new Promise<never>((_, reject) => { rejectBlocked = reject })
  const opening = openDB<CommonGroundDB>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      const profiles = db.createObjectStore('profiles', { keyPath: 'id' })
      profiles.createIndex('by-email', 'email', { unique: true })

      db.createObjectStore('settings', { keyPath: 'key' })

      const elections = db.createObjectStore('elections', { keyPath: 'id' })
      elections.createIndex('by-created', 'created_at')
      elections.createIndex('by-creator', 'creator')

      const ballots = db.createObjectStore('ballots', { keyPath: ['election_id', 'voter'] })
      ballots.createIndex('by-election', 'election_id')

      db.createObjectStore('agora', { keyPath: 'id' })
    },
    blocked() {
      rejectBlocked(fault('error.storageBlocked'))
    },
    blocking(_current, _next, event) {
      (event.target as IDBDatabase).close()
      if (database === attempt) database = null
    },
    terminated() {
      if (database === attempt) database = null
    },
  })
  const attempt = Promise.race([opening, blocked])
  database = attempt
  void attempt.catch(() => {
    if (database === attempt) database = null
    // If a blocked request eventually opens, release its connection so a retry can proceed.
    void opening.then((db) => db.close(), () => undefined)
  })
  return attempt
}

export interface VotingRepository {
  listProfiles(): Promise<Profile[]>
  getProfile(id: string): Promise<Profile | undefined>
  putProfile(profile: Profile): Promise<void>
  getSetting<T>(key: string): Promise<T | undefined>
  setSetting<T>(key: string, value: T): Promise<void>
  listElections(): Promise<ElectionRecord[]>
  getElection(id: string): Promise<ElectionRecord | undefined>
  putElection(record: ElectionRecord): Promise<void>
  listBallots(electionId?: string): Promise<Ballot[]>
  getBallot(electionId: string, voter: string): Promise<Ballot | undefined>
  putBallot(ballot: Ballot): Promise<void>
  listAgora(): Promise<AgoraSession[]>
  getAgora(id: string): Promise<AgoraSession | undefined>
  putAgora(session: AgoraSession): Promise<void>
}

export class IndexedDbRepository implements VotingRepository {
  async listProfiles(): Promise<Profile[]> {
    const db = await getDatabase()
    return db.getAll('profiles')
  }

  async getProfile(id: string): Promise<Profile | undefined> {
    const db = await getDatabase()
    return db.get('profiles', id)
  }

  async putProfile(profile: Profile): Promise<void> {
    const db = await getDatabase()
    await db.put('profiles', plain(profile))
    broadcast()
  }

  async getSetting<T>(key: string): Promise<T | undefined> {
    const db = await getDatabase()
    const entry = await db.get('settings', key)
    return entry?.value as T | undefined
  }

  async setSetting<T>(key: string, value: T): Promise<void> {
    const db = await getDatabase()
    await db.put('settings', { key, value: plain(value) })
    broadcast()
  }

  async listElections(): Promise<ElectionRecord[]> {
    const db = await getDatabase()
    return db.getAll('elections')
  }

  async getElection(id: string): Promise<ElectionRecord | undefined> {
    const db = await getDatabase()
    return db.get('elections', id)
  }

  async putElection(record: ElectionRecord): Promise<void> {
    const db = await getDatabase()
    await db.put('elections', plain(record))
    broadcast()
  }

  async listBallots(electionId?: string): Promise<Ballot[]> {
    const db = await getDatabase()
    if (electionId) return db.getAllFromIndex('ballots', 'by-election', electionId)
    return db.getAll('ballots')
  }

  async getBallot(electionId: string, voter: string): Promise<Ballot | undefined> {
    const db = await getDatabase()
    return db.get('ballots', [electionId, voter])
  }

  async putBallot(ballot: Ballot): Promise<void> {
    const db = await getDatabase()
    await db.put('ballots', plain(ballot))
    broadcast()
  }

  async listAgora(): Promise<AgoraSession[]> {
    const db = await getDatabase()
    return db.getAll('agora')
  }

  async getAgora(id: string): Promise<AgoraSession | undefined> {
    const db = await getDatabase()
    return db.get('agora', id)
  }

  async putAgora(session: AgoraSession): Promise<void> {
    const db = await getDatabase()
    await db.put('agora', plain(session))
    broadcast()
  }
}

export async function clearAllLocalData(): Promise<void> {
  if (database) {
    const db = await database
    db.close()
  }
  database = null
  await deleteDB(DB_NAME)
  broadcast()
}

export async function storageEstimate(): Promise<{ persisted: boolean; usage: number | null; quota: number | null }> {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return { persisted: false, usage: null, quota: null }
  }
  const persisted = (await navigator.storage.persisted?.()) ?? false
  const estimate = await navigator.storage.estimate?.()
  return { persisted, usage: estimate?.usage ?? null, quota: estimate?.quota ?? null }
}

export async function requestPersistence(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false
  return navigator.storage.persist()
}
