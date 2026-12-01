import { beforeAll, describe, expect, it } from 'vitest'

import type { BudgetNode, PaillierPrivateKeyData } from '@/types'
import { SCALE } from '@/types'
import {
  decryptTally,
  encryptVote,
  generateKeys,
} from '@/lib/crypto'
import { encryptBallot, publicKeyFrom, tally, verifyKeyPair } from '@/lib/crypto-core'

const KEY_BITS = 512

let keys: { public_key: string; private_key: PaillierPrivateKeyData }

beforeAll(async () => {
  keys = await generateKeys(KEY_BITS)
}, 60_000)

function budgetTree(): BudgetNode {
  return {
    id: '0'.repeat(32),
    name: 'Budget',
    color: null,
    children: [
      { id: '1'.repeat(32), name: 'Parks', color: null, children: [] },
      { id: '2'.repeat(32), name: 'Transit', color: null, children: [] },
    ],
  }
}

describe('Paillier key material', () => {
  it('generates a usable key pair', () => {
    expect(keys.public_key).toMatch(/^[0-9]+$/)
    expect(keys.public_key.length).toBeGreaterThan(100)
    expect(keys.private_key.n).toBe(keys.public_key)
    expect(keys.private_key.g).toMatch(/^[0-9]+$/)
    expect(() => verifyKeyPair(keys.private_key)).not.toThrow()
  })

  it('rejects corrupt private keys', () => {
    expect(() => verifyKeyPair({ ...keys.private_key, mu: '1' })).toThrow()
    expect(() => publicKeyFrom('42')).toThrow(/Invalid election encryption key/)
  })

  it('encrypts distinct ciphertexts for the same value', () => {
    const first = encryptBallot(keys.public_key, 'rating', { score: 50 })
    const second = encryptBallot(keys.public_key, 'rating', { score: 50 })
    expect(first.score).not.toBe(second.score)
    expect(first.score).toMatch(/^[0-9]+$/)
  })
})

describe('rating tally', () => {
  function ballots(scores: number[]) {
    return scores.map((score) => ({ ciphertexts: encryptBallot(keys.public_key, 'rating', { score }) }))
  }

  it('averages valid encrypted scores', () => {
    const result = tally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['score'],
      ballots: ballots([10, 20, 90]),
      kind: 'rating',
      total_budget: 100000,
    })
    expect(result.count).toBe(3)
    expect(result.result).toEqual({ average: 40 })
  })

  it('withholds results below three valid ballots', () => {
    const result = tally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['score'],
      ballots: ballots([10, 20]),
      kind: 'rating',
      total_budget: 100000,
    })
    expect(result).toEqual({ result: null, count: 2 })
  })

  it('skips structurally malformed ciphertexts', () => {
    const valid = ballots([30, 60])
    const missing = { ciphertexts: {} }
    const result = tally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['score'],
      ballots: [...valid, missing, { ciphertexts: { score: 'not-a-number' } }],
      kind: 'rating',
      total_budget: 100000,
    })
    expect(result).toEqual({ result: null, count: 2 })
  })

  it('keeps the election open when a forged ciphertext decrypts out of range', () => {
    expect(() =>
      tally({
        public_key: keys.public_key,
        private_key: keys.private_key,
        expected: ['score'],
        ballots: [...ballots([30, 60]), { ciphertexts: encryptBallot(keys.public_key, 'rating', { score: 1000 }) }],
        kind: 'rating',
        total_budget: 100000,
      }),
    ).toThrow(/remains open/)
  })
})

describe('budget tally', () => {
  function ballot(parks: number, transit: number) {
    return {
      ciphertexts: encryptBallot(keys.public_key, 'budget', {
        ['1'.repeat(32)]: parks,
        ['2'.repeat(32)]: transit,
      }),
    }
  }

  it('recovers averaged leaf percentages and amounts', () => {
    const result = tally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['1'.repeat(32), '2'.repeat(32)],
      ballots: [ballot(25, 75), ballot(50, 50), ballot(75, 25)],
      kind: 'budget',
      total_budget: 1000,
    })
    expect(result.count).toBe(3)
    expect(result.result).toEqual({
      percentages: { ['1'.repeat(32)]: 50, ['2'.repeat(32)]: 50 },
      amounts: { ['1'.repeat(32)]: 500, ['2'.repeat(32)]: 500 },
    })
  })

  it('rejects a ballot whose fields do not match the tree', () => {
    const result = tally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['1'.repeat(32), '2'.repeat(32)],
      ballots: [
        ballot(50, 50),
        ballot(50, 50),
        { ciphertexts: { ['1'.repeat(32)]: '123' } },
        { ciphertexts: { unknown: '123' } },
      ],
      kind: 'budget',
      total_budget: 1000,
    })
    expect(result).toEqual({ result: null, count: 2 })
  })

  it('rejects percentages that do not total 100', () => {
    const invalid = {
      ciphertexts: encryptBallot(keys.public_key, 'budget', {
        ['1'.repeat(32)]: 20,
        ['2'.repeat(32)]: 20,
      }),
    }
    expect(() =>
      tally({
        public_key: keys.public_key,
        private_key: keys.private_key,
        expected: ['1'.repeat(32), '2'.repeat(32)],
        ballots: [invalid, invalid, invalid],
        kind: 'budget',
        total_budget: 1000,
      }),
    ).toThrow(/Invalid aggregate/)
  })
})

describe('browser crypto facade', () => {
  it('falls back to in-thread crypto when workers are unavailable', async () => {
    const ciphertext = await encryptVote(keys.public_key, 'rating', { score: 70 })
    const result = await decryptTally({
      public_key: keys.public_key,
      private_key: keys.private_key,
      expected: ['score'],
      ballots: [ciphertext, ciphertext, ciphertext].map((value) => ({ ciphertexts: value })),
      kind: 'rating',
      total_budget: 100000,
    })
    expect(result.result).toEqual({ average: 70 })
    expect(SCALE).toBe(1_000_000)
  }, 60_000)
})
