import { describe, expect, it } from 'vitest'
import { readRoute, routeHref } from '@/lib/routes'

describe('public app links', () => {
  it.each([
    ['#inicio', '#/'],
    ['#exemplo-nota', '#/practice/rating'],
    ['#exemplo-orcamento?nivel=sombra', '#/practice/budget?level=shaded-seating'],
    ['#minhas-votacoes?votacao=one&nivel=two', '#/my-votes?election=one&level=two'],
    ['#laboratorio', '#/agora-lab'],
  ])('canonicalizes %s without losing the selection', (previous, current) => {
    const route = readRoute(previous)
    expect(routeHref(route.page, route)).toBe(current)
    expect(readRoute(current)).toEqual(route)
  })

  it('round-trips the public guide route', () => {
    expect(routeHref('guide')).toBe('#/how-it-works')
    expect(readRoute('#/how-it-works').page).toBe('guide')
  })

  it('retains a shareable guide lesson, step and reading mode', () => {
    const url = routeHref('guide', { lesson: 'practice', step: 3, view: 'all' })
    expect(url).toBe('#/how-it-works?lesson=practice&step=3&view=all')
    const route = readRoute(url)
    expect(routeHref(route.page, route)).toBe(url)
    expect(route.lesson).toBe('practice')
    expect(route.step).toBe(3)
    expect(route.view).toBe('all')
  })

  it('safely normalizes invalid guide links', () => {
    const unknown = readRoute('#/how-it-works?lesson=unknown&step=7&view=all')
    expect(routeHref(unknown.page, unknown)).toBe('#/how-it-works')
    const tooFar = readRoute('#/how-it-works?lesson=practice&step=9999')
    expect(routeHref(tooFar.page, tooFar)).toBe('#/how-it-works?lesson=practice&step=4')
    const badStep = readRoute('#/how-it-works?lesson=practice&step=-1')
    expect(routeHref(badStep.page, badStep)).toBe('#/how-it-works?lesson=practice')
  })

  it('round-trips English sample slugs and opaque custom level IDs', () => {
    expect(readRoute('#/practice/budget?level=accessible-paths').level).toBe('caminhos')
    const custom = 'e90b2381dba84976b7d0b0db61574dd7'
    expect(readRoute(routeHref('budget', { level: custom })).level).toBe(custom)
    expect(routeHref('workspace', { practice: 'rating' })).toBe('#/my-votes?practice=rating')
  })
})
