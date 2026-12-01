import { fault } from '@/i18n/messages'
import { PrivateKey, PublicKey, generateRandomKeys } from 'paillier-bigint'

import type { BudgetResult, ElectionKind, ElectionResult, PaillierPrivateKeyData } from '@/types'
import { SCALE } from '@/types'
import { ballotFieldsMatch } from './ballot-fields'

export interface GeneratedKeys {
  public_key: string
  private_key: PaillierPrivateKeyData
}

export interface TallyResult {
  result: ElectionResult
  count: number
}

export interface TallyInput {
  public_key: string
  private_key: PaillierPrivateKeyData
  expected: string[]
  remainders?: string[]
  ballots: { ciphertexts: Record<string, string> }[]
  kind: ElectionKind
  total_budget: number
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y) {
    const next = x % y
    x = y
    y = next
  }
  return x
}

export function publicKeyFrom(n: string | bigint, g?: string | bigint): PublicKey {
  const modulus = typeof n === 'bigint' ? n : BigInt(n)
  const generator = g === undefined ? modulus + 1n : typeof g === 'bigint' ? g : BigInt(g)
  if (modulus <= 0n || modulus % 2n === 0n) throw fault('error.invalidEncryptionKey')
  return new PublicKey(modulus, generator)
}

export function privateKeyFrom(data: PaillierPrivateKeyData): PrivateKey {
  const publicKey = publicKeyFrom(data.n, data.g)
  return new PrivateKey(BigInt(data.lambda), BigInt(data.mu), publicKey)
}

export function verifyKeyPair(privateKey: PaillierPrivateKeyData): void {
  const key = privateKeyFrom(privateKey)
  if (key.publicKey.n !== BigInt(privateKey.n)) throw fault('error.backupKeyMismatch')
  if (key.publicKey.g !== BigInt(privateKey.g)) throw fault('error.backupGeneratorMismatch')
  const probe = 42n
  const decrypted = key.decrypt(key.publicKey.encrypt(probe))
  if (decrypted !== probe) throw fault('error.backupCannotDecrypt')
}

export async function generateKeyPairData(bits: number): Promise<GeneratedKeys> {
  if (!Number.isInteger(bits) || bits < 512 || bits > 4096) throw fault('error.unsupportedKeySize')
  const { publicKey, privateKey } = await generateRandomKeys(bits, true)
  return {
    public_key: publicKey.n.toString(),
    private_key: {
      n: publicKey.n.toString(),
      g: publicKey.g.toString(),
      lambda: privateKey.lambda.toString(),
      mu: privateKey.mu.toString(),
    },
  }
}

export function encryptValues(
  publicKey: PublicKey,
  values: Record<string, bigint | number>,
): Record<string, string> {
  const ciphertexts: Record<string, string> = {}
  for (const [name, value] of Object.entries(values)) {
    ciphertexts[name] = publicKey.encrypt(BigInt(value)).toString()
  }
  return ciphertexts
}

export function encryptBallot(
  publicKeyText: string,
  kind: ElectionKind,
  values: Record<string, number>,
): Record<string, string> {
  const publicKey = publicKeyFrom(publicKeyText)
  if (kind === 'rating') {
    return encryptValues(publicKey, { score: Math.round(values.score) })
  }
  const scaled: Record<string, bigint> = {}
  for (const [id, percentage] of Object.entries(values)) {
    scaled[id] = BigInt(Math.round(percentage * SCALE))
  }
  return encryptValues(publicKey, scaled)
}

/**
 * Homomorphically total and decrypt a set of ballots. Malformed ciphertexts are
 * skipped individually; a result is released only with three valid ballots.
 */
export function tally({
  public_key,
  private_key,
  expected,
  remainders = [],
  ballots,
  kind,
  total_budget,
}: TallyInput): TallyResult {
  const publicKey = publicKeyFrom(public_key, private_key.g)
  const privateKey = new PrivateKey(BigInt(private_key.lambda), BigInt(private_key.mu), publicKey)
  const modulusSquared = publicKey.n * publicKey.n
  const expectedSet = new Set(expected)
  const remainderSet = new Set(kind === 'budget' ? remainders : [])
  const totals: Record<string, bigint> = {}
  let count = 0

  for (const ballot of ballots) {
    if (!ballotFieldsMatch(ballot.ciphertexts, expectedSet, remainderSet)) continue
    try {
      const encrypted: Record<string, bigint> = {}
      for (const [name, text] of Object.entries(ballot.ciphertexts)) {
        if (typeof text !== 'string' || !/^[0-9]+$/.test(text) || text.length > 2500) {
          throw new Error('Invalid ciphertext')
        }
        const value = BigInt(text)
        if (value <= 0n || value >= modulusSquared || gcd(value, publicKey.n) !== 1n) {
          throw new Error('Invalid ciphertext')
        }
        encrypted[name] = value
      }
      for (const [name, value] of Object.entries(encrypted)) {
        totals[name] = totals[name] === undefined ? value : publicKey.addition(totals[name], value)
      }
      count += 1
    } catch {
      // Ignore one malformed ballot rather than blocking a community closure.
    }
  }

  if (count < 3) return { result: null, count }

  const decoded: Record<string, number> = {}
  for (const [name, value] of Object.entries(totals)) {
    decoded[name] = Number(privateKey.decrypt(value)) / count
  }

  if (kind === 'rating') {
    const average = decoded.score
    if (!Number.isFinite(average) || average < 0 || average > 100) {
      throw fault('error.invalidAggregate')
    }
    return { result: { average }, count }
  }

  const percentages: Record<string, number> = {}
  for (const name of expected) percentages[name] = decoded[name] / SCALE
  // Old ballots contribute zero to every group remainder, while still counting in the average.
  for (const name of remainderSet) if (Object.hasOwn(decoded, name)) percentages[name] = decoded[name] / SCALE
  const values = Object.values(percentages)
  if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 100)) {
    throw fault('error.invalidAggregate')
  }
  const sum = values.reduce((total, value) => total + value, 0)
  if (Math.abs(sum - 100) > 0.001) throw fault('error.invalidAggregate')
  const amounts: Record<string, number> = {}
  for (const [name, value] of Object.entries(percentages)) amounts[name] = (value * total_budget) / 100
  const result: BudgetResult = { percentages, amounts }
  return { result, count }
}
