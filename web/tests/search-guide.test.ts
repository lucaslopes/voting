// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import SearchGuide from '@/components/SearchGuide.vue'
import { guideLessons } from '@/lib/guide-lessons'
import { searchGuide } from '@/lib/search-guide'

describe('guide search', () => {
  it('finds a step by words from its text, ignoring case and accents', () => {
    const results = searchGuide(guideLessons['pt-BR'].lessons, 'ORGANIZACAO chave?')
    expect(results.some((item) => item.lessonId === 'organizer' && item.stepTitle === 'Guarde sua cópia')).toBe(true)
    expect(searchGuide(guideLessons['pt-BR'].lessons, '   ')).toEqual([])
    expect(searchGuide(guideLessons['pt-BR'].lessons, 'termoqueinexiste')).toEqual([])
    expect(searchGuide(guideLessons['en-US'].lessons, 'BIKE lane').some((item) => item.lessonId === 'practice')).toBe(true)
  })

  it('opens the selected result at its original step', async () => {
    const wrapper = mount(SearchGuide)
    await wrapper.get('input').setValue('ciclovia')
    const buttons = wrapper.findAll('.guide-search-result')
    expect(buttons.length).toBeGreaterThan(0)
    const target = buttons.find((button) => button.text().includes('Escolha a ciclovia'))
    expect(target).toBeDefined()
    await target!.trigger('click')
    expect(wrapper.emitted('select')?.[0]).toEqual(['practice', 1])
  })
})
