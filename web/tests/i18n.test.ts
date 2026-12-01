import { describe, expect, it } from 'vitest'

import { chooseLocale, defaultLocale, locales, manifestFilename, supportedLocales, translate, translateMessage } from '@/i18n/catalogs'
import { formatDate, formatMoney, formatNumber, formatPercent } from '@/i18n/format'
import { errorDetail, msg, placeholders, type Catalog } from '@/i18n/messages'
import { createSession, nextRound, proposalBudget } from '@/lib/agora/agora'
import { formatCritique, formatOpinion } from '@/lib/agora/presentation'
import { importBundle } from '@/lib/imports'
import { validateElectionDraft } from '@/lib/validation'

function parameterNames(text: string): string[] {
  return [...new Set([...text.matchAll(placeholders)].map((match) => match[1]))].sort()
}

describe('localization catalogs', () => {
  it.each(supportedLocales)('covers every key and interpolation for %s', (locale) => {
    const reference: Catalog = locales['en-US'].messages
    const catalog: Catalog = locales[locale].messages
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(reference).sort())
    for (const key of Object.keys(reference) as (keyof Catalog)[]) {
      const baseline = reference[key]
      const entry = catalog[key]
      if (typeof baseline === 'string') {
        expect(typeof entry, key).toBe('string')
        expect((entry as string).trim(), key).not.toBe('')
        expect(parameterNames(entry as string), key).toEqual(parameterNames(baseline))
      } else {
        expect(typeof entry, key).toBe('object')
        if (typeof entry === 'string') throw new Error(`Expected plural message ${key}`)
        expect(entry.other.trim(), key).not.toBe('')
        for (const [category, text] of Object.entries(entry)) {
          expect(text.trim(), `${key}.${category}`).not.toBe('')
          expect(parameterNames(text), `${key}.${category}`).toEqual(parameterNames(baseline.other))
        }
      }
    }
  })

  it('resolves a saved preference, browser variants and the safe fallback', () => {
    expect(chooseLocale('en-US', ['pt-BR'])).toBe('en-US')
    expect(chooseLocale('pt-BR', ['en-US'])).toBe('pt-BR')
    expect(chooseLocale('invalid', ['es-AR', 'en-GB', 'pt-BR'])).toBe('en-US')
    expect(chooseLocale(null, ['PT-PT'])).toBe('pt-BR')
    expect(chooseLocale('__proto__', ['de-DE'])).toBe(defaultLocale)
    expect(new Set(supportedLocales.map(manifestFilename)).size).toBe(supportedLocales.length)
  })

  it('formats amounts, percentages and singular, plural and zero vote messages', () => {
    expect(formatNumber('en-US', 1234.56)).toBe('1,234.56')
    expect(formatNumber('pt-BR', 1234.56)).toBe('1.234,56')
    expect(formatMoney('en-US', 1234.56, 'BRL')).toBe('R$1,234.56')
    expect(formatMoney('pt-BR', 1234.56, 'USD')).toMatch(/^US\$\s1\.234,56$/)
    expect(formatPercent('en-US', 0.345)).toBe('34.5%')
    expect(formatPercent('pt-BR', 0.345)).toBe('34,5%')
    expect(formatDate('pt-BR', '2025-12-01T18:00:00Z')).toMatch(/dez/i)
    expect(formatDate('en-US', '2025-12-01T18:00:00Z')).toMatch(/Dec/)
    expect(translate('en-US', 'vote.localCount', { count: 1 })).toBe('1 vote in this browser')
    expect(translate('pt-BR', 'vote.localCount', { count: 2 })).toBe('2 votos neste navegador')
    expect(translate('pt-BR', 'vote.localCount', { count: 0 })).toBe('0 votos neste navegador')
  })

  it('translates the same structured validation error after crossing a boundary', () => {
    let problem: unknown
    try { validateElectionDraft({ kind: 'rating', question: ' ' }) } catch (error) { problem = error }
    const detail = structuredClone(errorDetail(problem, 'error.saveDecision'))
    expect(detail).toEqual(msg('validation.required', { field: msg('field.question') }))
    expect(translateMessage('en-US', detail)).toBe('Question is required')
    expect(translateMessage('pt-BR', detail)).toBe('Preencha o campo Pergunta')
    expect(translateMessage('pt-BR', errorDetail(new Error('private diagnostic'), 'error.openFile'))).toBe('Não foi possível abrir o arquivo.')
  })

  it('leaves published proposal text intact and localizes generated import text', () => {
    const published = {
      definition: {
        kind: 'rating', question: 'Délibération à Lyon', description: 'Détails', lower_label: 'Non', upper_label: 'Oui',
        currency: 'EUR', total_budget: 1234.56, budget: null,
      },
    }
    expect(importBundle(published, 'pt-BR').definition).toEqual(importBundle(published, 'en-US').definition)
    const shortDraft = importBundle({ kind: 'rating', question: 'Délibération à Lyon' }, 'pt-BR')
    expect(shortDraft.definition).toMatchObject({ question: 'Délibération à Lyon', upper_label: 'Concordo totalmente' })
    const legacy = importBundle({ question: 'Délibération à Lyon' }, 'pt-BR')
    expect(legacy.definition).toMatchObject({ question: 'Délibération à Lyon', lower_label: 'Discordo totalmente', currency: 'USD' })
    expect(translateMessage('pt-BR', legacy.warnings[0])).toMatch(/importa só a proposta/)
  })

  it('displays already saved Agora rounds in both languages without changing the simulation', async () => {
    const session = createSession({ seed: 7, scenario: 'different_priorities', mode: 'synthetic', welfare: 'mean', max_rounds: 3 }, { hasKey: false })
    const next = await nextRound(session, false, { hasKey: false })
    const snapshot = JSON.stringify(next)
    const profile = next.profiles[0]
    const round = next.rounds[0]
    expect(formatOpinion(profile, 'pt-BR')).toMatch(/Minha divisão preferida.*Parques/)
    expect(formatOpinion(profile, 'en-US')).toMatch(/My preferred allocation.*Parks/)
    expect(formatCritique(round.critiques[0], 'pt-BR')).not.toBe(formatCritique(round.critiques[0], 'en-US'))
    const { tree, allocations } = proposalBudget(round.allocation, 'pt-BR')
    expect(tree.children.map((project) => project.name)).toEqual(['Parques', 'Transporte', 'Espaços comunitários'])
    expect(tree.children.map((project) => allocations[project.id])).toEqual(round.allocation)
    expect(JSON.stringify(next)).toBe(snapshot)
  })
})
