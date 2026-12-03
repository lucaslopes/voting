// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import GuidePage from '@/components/GuidePage.vue'
import { guideLessons } from '@/lib/guide-lessons'

describe('step-by-step guide', () => {
  it('provides the same paths and number of steps in both languages', () => {
    expect(guideLessons['pt-BR'].lessons.map(({ id, steps }) => [id, steps.length])).toEqual(
      guideLessons['en-US'].lessons.map(({ id, steps }) => [id, steps.length]),
    )
  })
  it('opens a chosen path and moves one step at a time', async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    const wrapper = mount(GuidePage)
    await wrapper.findAll('.guide-path-button')[0]!.trigger('click')
    expect(wrapper.find('.guide-progress').text()).toContain('1')
    expect(wrapper.find('.guide-pagination button').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.guide-open-link').attributes('target')).toBe('_blank')
    await wrapper.find('.guide-next').trigger('click')
    expect(wrapper.find('.guide-progress').text()).toContain('2')
    await wrapper.find('.guide-pagination button').trigger('click')
    expect(wrapper.find('.guide-progress').text()).toContain('1')
    await wrapper.find('.guide-menu-button').trigger('click')
    expect(wrapper.findAll('.guide-path-button')).toHaveLength(5)
  })
})
