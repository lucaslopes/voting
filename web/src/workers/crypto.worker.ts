import { errorDetail, type Message } from '@/i18n/messages'
import { encryptBallot, generateKeyPairData, tally, type GeneratedKeys, type TallyInput, type TallyResult } from '@/lib/crypto-core'

/**
 * paillier-bigint spawns nested prime-search workers and creates their blob
 * URLs through `window.URL`. Module workers do not expose `window`, so provide
 * the property the library expects without touching the main thread.
 */
;(self as unknown as { window?: typeof globalThis }).window ??= globalThis

export type CryptoPayload =
  | { action: 'generate'; bits: number }
  | { action: 'encrypt'; publicKey: string; kind: 'rating' | 'budget'; values: Record<string, number> }
  | ({ action: 'tally' } & TallyInput)

export type CryptoRequest = CryptoPayload & { id: number }

export type CryptoResponse =
  | { id: number; ok: true; value: GeneratedKeys | Record<string, string> | TallyResult }
  | { id: number; ok: false; error: Message }

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CryptoRequest>) => void) | null
  postMessage: (message: CryptoResponse) => void
}

scope.onmessage = async (event: MessageEvent<CryptoRequest>) => {
  const request = event.data
  try {
    let value: GeneratedKeys | Record<string, string> | TallyResult
    if (request.action === 'generate') {
      value = await generateKeyPairData(request.bits)
    } else if (request.action === 'encrypt') {
      value = encryptBallot(request.publicKey, request.kind, request.values)
    } else {
      value = tally(request)
    }
    scope.postMessage({ id: request.id, ok: true, value })
  } catch (error) {
    scope.postMessage({
      id: request.id,
      ok: false,
      error: errorDetail(error, 'error.cryptoOperation'),
    })
  }
}
