import { describe, expect, it } from 'vitest'

import { canonicalJson, fingerprint, sha256Hex } from '@/lib/hash'
import {
  requireDate,
  requireEmail,
  requireIdentifier,
  requireRecord,
  requireText,
  validateBackup,
  validateBallot,
  validateBudgetTree,
  validateElectionDraft,
  validatePublishedElection,
  validateSettings,
} from '@/lib/validation'

const ID = 'a'.repeat(32)

describe('canonical hashing', () => {
  it('sorts object keys recursively', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    )
  })

  it('produces stable sha-256 fingerprints', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(await fingerprint({ a: 1, b: 2 })).toBe(await fingerprint({ b: 2, a: 1 }))
  })
})

describe('scalar validators', () => {
  it('trims text and enforces boundaries', () => {
    expect(requireText('  hello  ', 'Name')).toBe('hello')
    expect(() => requireText('   ', 'Name')).toThrow(/required/)
    expect(() => requireText('x'.repeat(6), 'Name', { max: 5 })).toThrow(/at most 5/)
  })

  it('validates identifiers and emails', () => {
    expect(requireIdentifier(ID)).toBe(ID)
    expect(() => requireIdentifier('not-an-id')).toThrow(/32-character/)
    expect(requireEmail('  person@example.org ')).toBe('person@example.org')
    expect(() => requireEmail('not-an-email')).toThrow(/name@example.org/)
    expect(() => requireEmail('a/b@example.org')).toThrow()
  })

  it('normalises dates and rejects invalid ones', () => {
    expect(requireDate('2024-01-02T03:04:05Z', 'Date')).toBe('2024-01-02T03:04:05.000Z')
    expect(() => requireDate('yesterday', 'Date')).toThrow(/ISO date/)
  })

  it('requires JSON objects', () => {
    expect(requireRecord({ a: 1 }, 'Thing')).toEqual({ a: 1 })
    expect(() => requireRecord([], 'Thing')).toThrow(/JSON object/)
    expect(() => requireRecord(null, 'Thing')).toThrow(/JSON object/)
  })
})

describe('budget trees', () => {
  it('normalises colours and fills missing ids', () => {
    const tree = validateBudgetTree({
      name: ' Budget ',
      color: '#AABBCC',
      children: [{ name: 'Leaf', children: [] }],
    })
    expect(tree.name).toBe('Budget')
    expect(tree.color).toBe('#aabbcc')
    expect(tree.children[0].id).toMatch(/^[a-f0-9]{32}$/)
  })

  it('rejects empty budgets, duplicate ids, and bad colours', () => {
    expect(() => validateBudgetTree({ name: 'Empty', children: [] })).toThrow(/at least one project/)
    expect(() =>
      validateBudgetTree({
        name: 'Root',
        children: [
          { id: ID, name: 'A' },
          { id: ID, name: 'B' },
        ],
      }),
    ).toThrow(/unique/)
    expect(() => validateBudgetTree({ name: 'Root', color: 'green', children: [{ name: 'A' }] })).toThrow(
      /#rrggbb/,
    )
  })
})

describe('election drafts', () => {
  it('accepts a rating draft and applies defaults', () => {
    const draft = validateElectionDraft({
      question: '  Should we build a park? ',
      description: '  Context ',
    })
    expect(draft.kind).toBe('rating')
    expect(draft.question).toBe('Should we build a park?')
    expect(draft.budget).toBeNull()
    expect(draft.lower_label).toBe('Strongly disagree')
    expect(draft.upper_label).toBe('Strongly agree')
    expect(draft.total_budget).toBe(100000)
    expect(draft.currency).toBe('USD')
  })

  it('accepts a budget draft with projects', () => {
    const draft = validateElectionDraft({
      kind: 'budget',
      question: 'Allocate the fund',
      budget: { name: 'Fund', children: [{ name: 'Pond' }] },
      total_budget: 2500,
      currency: 'EUR',
    })
    expect(draft.kind).toBe('budget')
    expect(draft.budget?.children).toHaveLength(1)
    expect(draft.total_budget).toBe(2500)
    expect(draft.currency).toBe('EUR')
  })

  it('rejects invalid combinations and values', () => {
    expect(() => validateElectionDraft({ question: 'Q', budget: { name: 'B' } })).toThrow(/cannot contain/)
    expect(() => validateElectionDraft({ kind: 'budget', question: 'Q' })).toThrow(/at least one project/)
    expect(() => validateElectionDraft({ kind: 'other', question: 'Q' })).toThrow(/rating or budget/)
    expect(() => validateElectionDraft({ question: 'Q', total_budget: 0 })).toThrow(/greater than 0/)
    expect(() => validateElectionDraft({ question: 'Q', currency: 'usd' })).toThrow(/three-letter/)
  })
})

describe('published elections, ballots, and backups', () => {
  const definition = {
    kind: 'rating' as const,
    question: 'Question',
    description: '',
    lower_label: 'Low',
    upper_label: 'High',
    budget: null,
    total_budget: 100000,
    currency: 'USD',
  }

  async function published() {
    const revision = await fingerprint(definition)
    return {
      id: ID,
      creator: 'owner@example.org',
      definition,
      revision,
      created_at: '2024-01-01T00:00:00.000Z',
      closed_at: null,
      status: 'open' as const,
      public_key: '9'.repeat(200),
      result: null,
      votes_counted: 0,
    }
  }

  it('validates structured publication envelopes', async () => {
    const election = await published()
    expect(validatePublishedElection(election).id).toBe(ID)
    expect(() => validatePublishedElection({ ...election, public_key: '12' })).toThrow(/encryption key/)
    expect(() => validatePublishedElection({ ...election, revision: 'bad' })).toThrow(/revision/)
    expect(() => validatePublishedElection({ ...election, status: 'closed' })).toThrow(/closure time/)
  })

  it('only allows results after closure with three ballots', async () => {
    const election = await published()
    expect(() =>
      validatePublishedElection({
        ...election,
        status: 'open',
        result: { average: 50 },
        votes_counted: 3,
      }),
    ).toThrow(/after closure/)
    expect(() =>
      validatePublishedElection({
        ...election,
        status: 'closed',
        closed_at: '2024-01-02T00:00:00.000Z',
        result: { average: 50 },
        votes_counted: 2,
      }),
    ).toThrow(/three participants/)
    expect(
      validatePublishedElection({
        ...election,
        status: 'closed',
        closed_at: '2024-01-02T00:00:00.000Z',
        result: { average: 50 },
        votes_counted: 3,
      }).result,
    ).toEqual({ average: 50 })
  })

  it('requires backup private keys to match their public key', async () => {
    const election = await published()
    expect(() => validateBackup({ version: 1, record: election })).toThrow(/missing its private key/)
    expect(() =>
      validateBackup({
        version: 1,
        record: {
          ...election,
          private_key: {
            n: '8'.repeat(200),
            g: '9'.repeat(200),
            lambda: '1'.repeat(200),
            mu: '2'.repeat(200),
          },
        },
      }),
    ).toThrow(/does not match/)
  })

  it('validates ballot ciphertext envelopes', () => {
    const ballot = {
      election_id: ID,
      voter: 'voter@example.org',
      revision: 'b'.repeat(64),
      public_key: '9'.repeat(200),
      submitted_at: '2024-01-01T00:00:00.000Z',
      ciphertexts: { score: '12345' },
    }
    expect(validateBallot(ballot).ciphertexts.score).toBe('12345')
    expect(() => validateBallot({ ...ballot, ciphertexts: { score: '12x' } })).toThrow(/invalid ciphertext/)
    expect(() => validateBallot({ ...ballot, public_key: 'abc' })).toThrow(/encryption key/)
  })

  it('sanitises settings and bounds the Jev timeout', () => {
    expect(validateSettings({ active_profile_id: 'x', typesafe_timeout_seconds: 20, onboarded: true })).toEqual({
      active_profile_id: 'x',
      typesafe_timeout_seconds: 20,
      onboarded: true,
    })
    expect(() => validateSettings({ typesafe_timeout_seconds: 1 })).toThrow(/between 5 and 60/)
  })
})
