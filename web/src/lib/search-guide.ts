import type { GuideLesson } from './guide-lessons'

export type GuideSearchResult = {
  lessonId: string
  lessonTitle: string
  stepIndex: number
  stepTitle: string
  description: string
}

/** Search is accent- and case-insensitive, and matches all words in any order. */
function searchable(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
}

export function searchGuide(lessons: readonly GuideLesson[], query: string): GuideSearchResult[] {
  const words = searchable(query).trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const found: GuideSearchResult[] = []
  for (const lesson of lessons) {
    lesson.steps.forEach((step, stepIndex) => {
      const text = searchable([lesson.title, lesson.intro, step.title, step.body, step.expect, step.command].filter(Boolean).join(' '))
      if (words.every((word) => text.includes(word))) {
        found.push({ lessonId: lesson.id, lessonTitle: lesson.title, stepIndex, stepTitle: step.title, description: step.body })
      }
    })
  }
  return found
}
