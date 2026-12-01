// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '@/App.vue'
import { useI18n } from '@/i18n'
import { initialDemoPriorities, localizedDemoBudget, persistDemoBallot, readDemoBallots } from '@/lib/demo'
import { useAppStore } from '@/stores/app'
import type { ElectionSummary } from '@/types'

vi.mock('@/composables/usePwa', () => ({ usePwa: () => ({ online: true }) }))

const budget = '#/practice/budget'
const rating = '#/practice/rating'
const workspace = '#/my-votes'
const budgetHistory = '#/my-votes?practice=budget'
const question = 'How would you improve the square?'
let app: VueWrapper | undefined

function openApp(hash: string, elections: ElectionSummary[] = []): VueWrapper {
  app?.unmount()
  window.history.replaceState(null, '', hash)
  const pinia = createPinia()
  const store = useAppStore(pinia)
  vi.spyOn(store, 'initialize').mockImplementation(async () => {
    if (elections.length) {
      store.activeProfile = { id: 'alice', name: 'Alice', email: 'alice@example.test', color: '#244e41', created_at: '2024-01-01' }
      store.elections = elections
    }
    store.ready = true
  })
  app = mount(App, { attachTo: document.body, global: { plugins: [pinia] } })
  return app
}

async function followLink(wrapper: VueWrapper, href: string): Promise<void> {
  const link = wrapper.get(`a[href="${href}"]`)
  const oldURL = location.href
  window.history.pushState(null, '', link.attributes('href'))
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }))
  await flushPromises()
}

async function setShare(wrapper: VueWrapper, value: number): Promise<void> {
  const slider = wrapper.get<HTMLInputElement>('input[type="range"]')
  slider.element.valueAsNumber = value
  await slider.trigger('input')
}

beforeEach(() => {
  localStorage.clear()
  useI18n().setLocale('en-US')
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
})

afterEach(() => {
  app?.unmount()
  app = undefined
  vi.restoreAllMocks()
})

describe('practice budget save and history', () => {
  it('replaces Save vote changes with confirmation and opens the saved vote from My Votes after reload', async () => {
    persistDemoBallot({ kind: 'budget', value: initialDemoPriorities() })
    const wrapper = openApp(budget)
    await setShare(wrapper, 62)
    const submit = wrapper.get('button[type="submit"]')
    expect(submit.text()).toBe('Save vote changes')
    await wrapper.get('form.sample-panel').trigger('submit')
    expect(wrapper.get('.sample-actions [role="status"]').text()).toContain('Practice vote saved')
    expect(wrapper.find('.sample-actions button[type="submit"]').exists()).toBe(false)
    const actions = wrapper.get('.sample-actions')
    expect(document.activeElement).toBe(actions.get(`a[href="${budgetHistory}"]`).element)
    await followLink(actions, budgetHistory)
    const historyLink = wrapper.get('.vote-history a')
    expect(historyLink.text()).toContain(question)
    expect(document.activeElement).toBe(historyLink.element)
    expect(wrapper.text()).toContain('Saved practice votes')
    expect(wrapper.find('.workspace-empty').exists()).toBe(false)
    const reloaded = openApp(workspace)
    await followLink(reloaded.get('.vote-history'), budget)
    expect(reloaded.get<HTMLInputElement>('input[type="range"]').element.valueAsNumber).toBe(62)
  })

  it('keeps the draft and offers a retry if the browser rejects the save', async () => {
    const saved = initialDemoPriorities()
    persistDemoBallot({ kind: 'budget', value: saved })
    const wrapper = openApp(budget)
    await setShare(wrapper, 73)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError')
    })
    await wrapper.get('form.sample-panel').trigger('submit')
    expect(wrapper.get('.sample-actions [role="alert"]').text()).toContain('Your changes are still here.')
    expect(wrapper.get<HTMLInputElement>('input[type="range"]').element.valueAsNumber).toBe(73)
    expect(wrapper.find('.sample-actions button[type="submit"][disabled]').exists()).toBe(false)
    expect(wrapper.find('.sample-actions a').exists()).toBe(false)
    expect(readDemoBallots().budget).toEqual(saved)

    write.mockRestore()
    await wrapper.get('form.sample-panel').trigger('submit')
    expect(wrapper.find('.sample-actions [role="alert"]').exists()).toBe(false)
    expect(readDemoBallots().budget?.praca[0].percent).toBe(73)
  })

  it('refreshes an already open My Votes page when another tab saves a vote', async () => {
    const wrapper = openApp(workspace)
    expect(wrapper.find('.vote-history').exists()).toBe(false)
    persistDemoBallot({ kind: 'budget', value: initialDemoPriorities() })
    window.dispatchEvent(new StorageEvent('storage', { key: 'common-ground-demo-v3-budget' }))
    await flushPromises()
    expect(wrapper.get('.vote-history a').text()).toContain(question)
  })

  it('keeps its confirmed vote in My Votes if storage becomes inaccessible in the same tab', async () => {
    const wrapper = openApp(budget)
    await wrapper.get('form.sample-panel').trigger('submit')
    expect(wrapper.get('.sample-save-confirmation').text()).toContain('Practice vote saved')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is unavailable', 'SecurityError')
    })
    await followLink(wrapper.get('.sample-actions'), budgetHistory)
    expect(wrapper.get('#practice-vote-budget').text()).toContain(question)
  })

  it('reopens both saved practice ballots without a signed-in profile', async () => {
    const wrapper = openApp(budget)
    await setShare(wrapper, 76)
    await wrapper.get('form.sample-panel').trigger('submit')
    await followLink(wrapper.get('.app-nav'), '#/')
    await followLink(wrapper, rating)
    await setShare(wrapper, 42)
    await wrapper.get('form.sample-panel').trigger('submit')
    await followLink(wrapper.get('.sample-actions'), '#/my-votes?practice=rating')
    expect(wrapper.findAll('.vote-history a').map((link) => link.attributes('href'))).toEqual([rating, budget])
    expect(document.activeElement?.id).toBe('practice-vote-rating')
    expect(wrapper.get('.saved-rating').text()).toBe('Your rating: 42 / 100')
    await followLink(wrapper.get('.vote-history'), rating)
    expect(wrapper.text()).toContain('Your rating: 42')
  })

  it('shows the amounts and order of a saved custom budget directly in the history', () => {
    const tree = localizedDemoBudget((key) => key)
    tree.children = tree.children.filter(({ id }) => id !== 'arvores')
    tree.children.push(
      { id: 'test-slice', name: 'teste', color: null, children: [] },
      { id: 'new-slice', name: 'novo', color: null, children: [] },
    )
    const priorities = initialDemoPriorities()
    delete priorities.arvores
    delete priorities.sombra
    priorities.praca = [
      { id: 'lazer', percent: 41.67 },
      { id: 'test-slice', percent: 26.33 },
      { id: 'acessibilidade', percent: 44.43 },
      { id: 'new-slice', percent: 61.23 },
    ]
    expect(persistDemoBallot({ kind: 'budget', value: priorities, tree })).toBe(true)

    const wrapper = openApp(budgetHistory)
    const breakdown = wrapper.get('.saved-practice-budget > .saved-budget-breakdown')
    const rows = breakdown.findAll(':scope > .saved-budget-entry > .saved-budget-row')
    expect(rows.map((row) => row.get('span').text())).toEqual(['Recreation', 'teste', 'Accessibility', 'novo'])
    expect(rows[1].text()).toContain('R$15,358.29')
    expect(rows[3].text()).toContain('R$14,621.34')
    expect(breakdown.get(':scope > .saved-budget-remainder').text()).toContain('R$9,258.04')
    expect(breakdown.get('details summary').text()).toBe('Subprojects in Recreation')
    expect(breakdown.get('details ul').text()).toContain('Playground')
  })

  it('opens a nested budget from an old Portuguese link and replaces it with the English route', () => {
    const wrapper = openApp('#exemplo-orcamento?nivel=lazer')
    expect(location.hash).toBe('#/practice/budget?level=recreation')
    expect(wrapper.get('.ranked-budget-heading h3').text()).toBe('Recreation')
  })
})

describe('Demo landing', () => {
  it('shows the active profile’s created votes and opens the original election in My Votes', async () => {
    const created: ElectionSummary = {
      id: 'my-election', creator: 'alice@example.test', revision: 'a'.repeat(64),
      definition: {
        kind: 'rating', question: 'Which park should we renew?', description: '',
        lower_label: 'Low', upper_label: 'High', budget: null, total_budget: 100000, currency: 'USD',
      },
      created_at: '2024-01-01', closed_at: null, status: 'open', public_key: '1', result: null,
      votes_counted: 0, is_owner: true, has_voted: false, can_edit: true,
    }
    const imported: ElectionSummary = {
      ...created, id: 'imported', creator: 'bob@example.test',
      definition: { ...created.definition, question: 'A vote from another profile' },
      is_owner: false, can_edit: false,
    }
    const wrapper = openApp('#/', [created, imported])
    await flushPromises()
    const list = wrapper.get('[aria-labelledby="demo-created-title"]')
    expect(list.text()).toContain(created.definition.question)
    expect(list.text()).not.toContain(imported.definition.question)
    expect(wrapper.get('[aria-labelledby="demo-title"]').findAll('.demo-card')).toHaveLength(2)
    expect(wrapper.get('.app-footer-identity').text()).toContain('Independent prototype')
    expect(wrapper.get('.app-footer-credit').text()).toContain('tools from OpenMined')
    await followLink(list, '#/my-votes?election=my-election')
    const card = wrapper.get('#vote-my-election')
    expect(card.text()).toContain(created.definition.question)
    expect(document.activeElement).toBe(card.element)
  })
})
