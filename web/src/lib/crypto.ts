import type { ElectionKind } from '@/types'
import { fault, MessageError } from '@/i18n/messages'
import { encryptBallot, generateKeyPairData, tally, type GeneratedKeys, type TallyInput, type TallyResult } from './crypto-core'
import type { CryptoPayload, CryptoResponse } from '../workers/crypto.worker'

export type { GeneratedKeys, TallyResult } from './crypto-core'

let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null
  if (worker) return worker
  worker = new Worker(new URL('../workers/crypto.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent<CryptoResponse>) => {
    const message = event.data
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.ok) request.resolve(message.value)
    else request.reject(new MessageError(message.error))
  }
  worker.onerror = () => {
    const error = fault('error.cryptoWorker')
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    worker?.terminate()
    worker = null
  }
  return worker
}

function call<T>(request: CryptoPayload): Promise<T> {
  const active = getWorker()
  if (!active) {
    return fallback(request) as Promise<T>
  }
  return new Promise<T>((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    active.postMessage({ ...request, id })
  })
}

async function fallback(request: CryptoPayload): Promise<unknown> {
  if (request.action === 'generate') return generateKeyPairData(request.bits)
  if (request.action === 'encrypt') return encryptBallot(request.publicKey, request.kind, request.values)
  return tally(request)
}

export function generateKeys(bits: number): Promise<GeneratedKeys> {
  return call<GeneratedKeys>({ action: 'generate', bits })
}

export function encryptVote(
  publicKey: string,
  kind: ElectionKind,
  values: Record<string, number>,
): Promise<Record<string, string>> {
  return call<Record<string, string>>({ action: 'encrypt', publicKey, kind, values })
}

export function decryptTally(input: TallyInput): Promise<TallyResult> {
  return call<TallyResult>({ action: 'tally', ...input })
}
