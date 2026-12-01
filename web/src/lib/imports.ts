import { fault, msg } from '@/i18n/messages'
import { translate, type Locale } from '@/i18n/catalogs'
import type { BudgetNode, ElectionDraft, Identifier, ImportPreview } from '@/types'
import { newBudgetNode, requireRecord, validateElectionDraft } from './validation'

function safeColor(value: unknown): string | null {
  if (typeof value === 'string' && value.length === 7 && value.startsWith('#')) {
    try {
      Number.parseInt(value.slice(1), 16)
      return value
    } catch {
      return null
    }
  }
  return null
}

function legacyBudget(raw: unknown, locale: Locale): { node: BudgetNode; suggestions: Record<Identifier, number> } {
  let count = 0

  function convert(value: unknown, depth = 0): { node: BudgetNode; suggestions: Record<Identifier, number> } {
    count += 1
    if (depth > 6 || count > 200) {
      throw fault('error.invalidLegacyTree')
    }
    const item = requireRecord(value, msg('field.importedNode'))
    const childrenRaw = item.children ?? item.slices ?? []
    if (!Array.isArray(childrenRaw)) throw fault('validation.children')
    const converted = childrenRaw.map((child) => convert(child, depth + 1))
    const defaultName = translate(locale, 'import.project')
    const name = item.name === undefined ? defaultName : String(item.name).trim()
    const node: BudgetNode = {
      ...newBudgetNode(name || defaultName),
      color: safeColor(item.color),
      children: converted.map((child) => child.node),
    }
    const suggestions: Record<Identifier, number> = {}
    for (const child of converted) Object.assign(suggestions, child.suggestions)
    if (!node.children.length) return { node, suggestions }

    const hasPercentages = childrenRaw.some(
      (child) => typeof child === 'object' && child !== null && typeof (child as Record<string, unknown>).percentage === 'number',
    )
    const values: number[] = []
    let remainder = 100
    if (hasPercentages) {
      for (const child of childrenRaw) {
        const rawValue =
          typeof child === 'object' && child !== null ? (child as Record<string, unknown>).percentage : undefined
        const value = typeof rawValue === 'number' && !Number.isNaN(rawValue) ? rawValue : 0
        if (value < 0 || value > 100) throw fault('error.legacyShare')
        const share = (remainder * value) / 100
        values.push(share)
        remainder -= share
      }
    } else {
      values.push(...node.children.map(() => 100 / node.children.length))
      remainder = 0
    }
    if (remainder > 0.000001) {
      const extra = { ...newBudgetNode(translate(locale, 'import.remainder')), color: '#d9d9d9' }
      node.children.push(extra)
      values.push(remainder)
    } else if (values.length) {
      values[values.length - 1] += remainder
    }
    node.children.forEach((child, index) => {
      suggestions[child.id] = Math.round(values[index] * 1e8) / 1e8
    })
    return { node, suggestions }
  }

  return convert(raw)
}

/** Return a draft plus migration warnings and optional allocation suggestions. */
export function importBundle(data: unknown, locale: Locale = 'en-US'): ImportPreview {
  const raw = requireRecord(data, msg('field.import'))
  const warnings = [msg('import.priorData')]
  const lowerLabel = translate(locale, 'editor.defaultLow')
  const upperLabel = translate(locale, 'editor.defaultHigh')
  const previewDraft = (value: unknown): ElectionDraft => {
    const draft = requireRecord(value, msg('field.decision'))
    return validateElectionDraft({
      ...draft,
      lower_label: draft.lower_label ?? lowerLabel,
      upper_label: draft.upper_label ?? upperLabel,
    })
  }
  if ('definition' in raw) {
    const definition = previewDraft(raw.definition)
    return { definition, suggested_allocations: {}, warnings }
  }
  if ('kind' in raw) {
    const definition = previewDraft(raw)
    return { definition, suggested_allocations: {}, warnings }
  }
  if ('question' in raw) {
    const description = translate(locale, 'import.freshDescription')
    const definition = validateElectionDraft({
      kind: 'rating',
      question: raw.question,
      description,
      lower_label: raw.lowerValue ?? raw.leftistValue ?? lowerLabel,
      upper_label: raw.upperValue ?? raw.rightistValue ?? upperLabel,
    })
    warnings.push(msg('import.freshRating'))
    return { definition, suggested_allocations: {}, warnings }
  }

  const { node, suggestions } = legacyBudget(raw, locale)
  const definition: ElectionDraft = validateElectionDraft({
    kind: 'budget',
    question: translate(locale, 'import.budgetQuestion', { name: node.name }),
    budget: node,
    description: translate(locale, 'import.budgetDescription'),
    lower_label: lowerLabel,
    upper_label: upperLabel,
  })
  warnings.push(msg('import.sequential'))
  return { definition, suggested_allocations: suggestions, warnings }
}
