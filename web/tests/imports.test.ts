import { describe, expect, it } from 'vitest'

import { importBundle } from '@/lib/imports'
import { translateMessage } from '@/i18n/catalogs'

describe('definition imports', () => {
  it('imports a current rating definition', () => {
    const preview = importBundle({
      kind: 'rating',
      question: 'Should we build a park?',
      description: 'A green space.',
      lower_label: 'No',
      upper_label: 'Yes',
    })
    expect(preview.definition.kind).toBe('rating')
    expect(preview.definition.question).toBe('Should we build a park?')
    expect(preview.suggested_allocations).toEqual({})
    expect(translateMessage('en-US', preview.warnings[0])).toMatch(/Previous votes/)
  })

  it('wraps a published definition and strips its voted fields', () => {
    const preview = importBundle({
      definition: {
        kind: 'rating',
        question: 'Keep going?',
        description: '',
        lower_label: 'Low',
        upper_label: 'High',
      },
      revision: 'f'.repeat(64),
      result: { average: 75 },
    })
    expect(preview.definition.question).toBe('Keep going?')
    expect(preview.definition.budget).toBeNull()
  })

  it('migrates a legacy binary question', () => {
    const preview = importBundle({
      question: 'Old question',
      leftistValue: 'Disagree',
      rightistValue: 'Agree',
    })
    expect(preview.definition.kind).toBe('rating')
    expect(preview.definition.lower_label).toBe('Disagree')
    expect(preview.definition.upper_label).toBe('Agree')
    expect(preview.warnings.map((warning) => translateMessage('en-US', warning)).join(' ')).toMatch(/fresh rating decision/)
  })

  it('converts sequential legacy budget percentages into sibling shares', () => {
    const preview = importBundle({
      name: 'Community fund',
      slices: [
        { name: 'Parks', percentage: 60 },
        { name: 'Transit', percentage: 30 },
      ],
    })
    const children = preview.definition.budget!.children
    expect(children.map((child) => child.name)).toEqual(['Parks', 'Transit', 'Unallocated remainder'])
    const suggestions = children.map((child) => preview.suggested_allocations[child.id])
    expect(suggestions).toEqual([60, 12, 28])
    expect(suggestions.reduce((sum, value) => sum + value, 0)).toBe(100)
    expect(preview.warnings.map((warning) => translateMessage('en-US', warning)).join(' ')).toMatch(/sequential percentages/)
  })

  it('splits legacy budgets evenly without percentages', () => {
    const preview = importBundle({
      name: 'Fund',
      children: [{ name: 'One' }, { name: 'Two' }, { name: 'Three' }, { name: 'Four' }],
    })
    const values = Object.values(preview.suggested_allocations)
    expect(values).toEqual([25, 25, 25, 25])
  })

  it('preserves nested legacy groups', () => {
    const preview = importBundle({
      name: 'Fund',
      children: [
        {
          name: 'Parks',
          percentage: 50,
          children: [
            { name: 'Gardens', percentage: 50 },
            { name: 'Paths', percentage: 50 },
          ],
        },
        { name: 'Transit', percentage: 50 },
      ],
    })
    const parks = preview.definition.budget!.children[0]
    expect(parks.children.map((child) => child.name)).toEqual(['Gardens', 'Paths', 'Unallocated remainder'])
    expect(preview.definition.budget!.children.map((child) => child.name)).toEqual([
      'Parks',
      'Transit',
      'Unallocated remainder',
    ])
    expect(Object.keys(preview.suggested_allocations)).toHaveLength(6)
  })

  it('rejects unsafe or malformed imports', () => {
    expect(() => importBundle(null)).toThrow(/JSON object/)
    expect(() =>
      importBundle({
        name: 'Fund',
        children: [{ name: 'A', percentage: 120 }],
      }),
    ).toThrow(/between 0 and 100/)
    expect(() =>
      importBundle({
        name: 'Fund',
        children: [{ name: 'A', color: 'javascript:alert(1)' }],
      }),
    ).not.toThrow()
  })
})
