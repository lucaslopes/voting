import { guideLessons } from './guide-lessons'

const paths = {
  home: '#/',
  rating: '#/practice/rating',
  budget: '#/practice/budget',
  workspace: '#/my-votes',
  lab: '#/agora-lab',
  guide: '#/how-it-works',
} as const

export type Page = keyof typeof paths
export type PracticeKind = 'rating' | 'budget'

type RouteParams = {
  election?: string | null
  level?: string | null
  practice?: PracticeKind | null
  lesson?: string | null
  step?: number | null
  view?: 'all' | null
}

const pages = new Map<string, Page>([
  ...Object.entries(paths).map(([page, hash]): [string, Page] => [hash, page as Page]),
  ['#inicio', 'home'],
  ['#exemplo-nota', 'rating'],
  ['#exemplo-orcamento', 'budget'],
  ['#minhas-votacoes', 'workspace'],
  ['#laboratorio', 'lab'],
])

// Keep saved practice ballots keyed by their original IDs while URLs use English.
const practiceSlugs = new Map<string, string>([
  ['praca', 'square'],
  ['arvores', 'trees-and-shade'],
  ['plantio', 'tree-planting'],
  ['sombra', 'shaded-seating'],
  ['pergolados', 'pergolas'],
  ['bancos', 'benches'],
  ['lazer', 'recreation'],
  ['parquinho', 'playground'],
  ['quadra', 'sports-court'],
  ['acessibilidade', 'accessibility'],
  ['rampas', 'access-ramps'],
  ['caminhos', 'accessible-paths'],
])
const practiceIds = new Map([...practiceSlugs].map(([id, slug]) => [slug, id]))

export function readRoute(hash: string) {
  const [fragment, query] = hash.split('?', 2)
  const page = pages.get(fragment) ?? 'home'
  const params = new URLSearchParams(query)
  const level = params.get('level') ?? params.get('nivel')
  const practice = params.get('practice')
  const lesson = params.get('lesson')
  const step = params.get('step')
  const foundLesson = page === 'guide' ? guideLessons['en-US'].lessons.find((item) => item.id === lesson) : undefined
  const stepNumber = step && /^[1-9]\d{0,3}$/.test(step) ? Number(step) : null
  return {
    page,
    election: params.get('election') ?? params.get('votacao'),
    level: page === 'budget' && level ? practiceIds.get(level) ?? level : level,
    practice: practice === 'rating' || practice === 'budget' ? practice : null,
    lesson: foundLesson?.id ?? null,
    step: foundLesson && stepNumber ? Math.min(stepNumber, foundLesson.steps.length) : null,
    view: foundLesson && params.get('view') === 'all' ? 'all' : null,
  } satisfies RouteParams & { page: Page }
}

export function routeHref(page: Page, { election, level, practice, lesson, step, view }: RouteParams = {}): string {
  const params = new URLSearchParams()
  if (page === 'workspace') {
    if (practice) params.set('practice', practice)
    if (election) {
      params.set('election', election)
      if (level) params.set('level', level)
    }
  }
  if (page === 'budget' && level && level !== 'praca') {
    params.set('level', practiceSlugs.get(level) ?? level)
  }
  if (page === 'guide' && lesson) {
    params.set('lesson', lesson)
    if (step && Number.isInteger(step) && step > 0 && step <= 9999) params.set('step', String(step))
    if (view === 'all') params.set('view', 'all')
  }
  return params.size ? `${paths[page]}?${params}` : paths[page]
}
