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

  it('round-trips English sample slugs and opaque custom level IDs', () => {
    expect(readRoute('#/practice/budget?level=accessible-paths').level).toBe('caminhos')
    const custom = 'e90b2381dba84976b7d0b0db61574dd7'
    expect(readRoute(routeHref('budget', { level: custom })).level).toBe(custom)
    expect(routeHref('workspace', { practice: 'rating' })).toBe('#/my-votes?practice=rating')
  })
})
