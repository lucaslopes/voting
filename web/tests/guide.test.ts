// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import GuidePage from '@/components/GuidePage.vue'
import { guideLessons } from '@/lib/guide-lessons'
import { nextTick } from 'vue'

async function navigate(hash: string) {
  window.location.hash = hash
  window.dispatchEvent(new HashChangeEvent('hashchange'))
  await nextTick()
}

describe('step-by-step guide', () => {
  it('provides the same paths and number of steps in both languages', () => {
    expect(guideLessons['pt-BR'].lessons.map(({ id, steps }) => [id, steps.length])).toEqual(
      guideLessons['en-US'].lessons.map(({ id, steps }) => [id, steps.length]),
    )
  })
  it('opens a chosen path and moves one step at a time', async () => {
    window.location.hash = '#/how-it-works'
    HTMLElement.prototype.scrollIntoView = vi.fn()
    const wrapper = mount(GuidePage)
    expect(wrapper.findAll('.guide-path-button')).toHaveLength(5)
    expect(wrapper.findAll('.guide-path-button')[0]!.attributes('href')).toBe('#/how-it-works?lesson=practice&step=1')
    await navigate('#/how-it-works?lesson=practice&step=1')
    expect(wrapper.find('.guide-progress').text()).toContain('1')
    expect(wrapper.find('.guide-open-link').attributes('target')).toBe('_blank')
    expect(wrapper.find('.guide-next').attributes('href')).toBe('#/how-it-works?lesson=practice&step=2')
    await navigate('#/how-it-works?lesson=practice&step=2')
    expect(wrapper.find('.guide-progress').text()).toContain('2')
    await navigate('#/how-it-works?lesson=practice&step=1')
    expect(wrapper.find('.guide-progress').text()).toContain('1')
    await navigate('#/how-it-works')
    expect(wrapper.findAll('.guide-path-button')).toHaveLength(5)
    wrapper.unmount()
  })

  it('opens a shared step directly, supports history and shows every step on request', async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.location.hash = '#/how-it-works?lesson=practice&step=4'
    const wrapper = mount(GuidePage)
    expect(wrapper.find('.guide-progress').text()).toContain('4')
    expect(wrapper.findAll('.guide-toc li')).toHaveLength(4)
    await navigate('#/how-it-works?lesson=practice&step=2')
    expect(wrapper.find('.guide-progress').text()).toContain('2')
    await navigate('#/how-it-works?lesson=practice&step=2&view=all')
    expect(wrapper.findAll('.guide-all-steps article')).toHaveLength(4)
    expect(wrapper.findAll('.guide-all-steps article')[3]!.find('a[href*="step=4"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('opens a matching step from search with a shareable URL', async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.location.hash = '#/how-it-works'
    const wrapper = mount(GuidePage)
    await wrapper.find('.guide-search input').setValue('Terminal')
    const result = wrapper.find('.guide-search-result')
    expect(result.exists()).toBe(true)
    await result.trigger('click')
    expect(window.location.hash).toMatch(/^#\/how-it-works\?lesson=network&step=/)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await nextTick()
    expect(wrapper.find('.guide-progress').exists()).toBe(true)
    wrapper.unmount()
  })
})
