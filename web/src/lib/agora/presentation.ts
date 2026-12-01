import { translate, type Locale } from '@/i18n/catalogs'
import { formatList, formatNumber } from '@/i18n/format'
import type { MessageKey } from '@/i18n/messages'
import type { RoundCritique, SyntheticProfile } from '@/types'

export const agoraBranchLabels = [
  ['agora.parks', 'agora.greenSpaces', ['agora.communityGardens', 'agora.pocketParks']],
  ['agora.transport', 'agora.transitNetwork', ['agora.busLanes', 'agora.transitHubs']],
  ['agora.communitySpaces', 'agora.civicFacilities', ['agora.libraries', 'agora.communityCenters']],
] as const satisfies readonly (readonly [MessageKey, MessageKey, readonly MessageKey[]])[]

function projectName(index: number, locale: Locale): string {
  return translate(locale, agoraBranchLabels[index][0])
}

function share(value: number, locale: Locale): string {
  return formatNumber(locale, value / 100, { style: 'percent', maximumFractionDigits: 1 })
}

export function formatAllocation(point: readonly number[], locale: Locale): string {
  return formatList(locale, agoraBranchLabels.map(([project], index) =>
    translate(locale, 'agora.budgetShare', { project: translate(locale, project), share: share(point[index], locale) }),
  ))
}

// Use the structured inputs so older saved rounds can be displayed in either language.
export function formatOpinion(profile: SyntheticProfile, locale: Locale): string {
  return translate(locale, profile.compromise_weight > 0.5 ? 'agora.opinionStrong' : 'agora.opinionReluctant', {
    ideal: formatAllocation(profile.ideal, locale),
    compromise: formatAllocation(profile.compromise, locale),
    project: projectName(profile.floor_project, locale),
    minimum: share(profile.floor, locale),
  })
}

export function formatCritique(critique: RoundCritique, locale: Locale): string {
  return critique.satisfied
    ? translate(locale, 'agora.critiqueSupport')
    : translate(locale, 'agora.critiqueRequest', { project: projectName(critique.project_index, locale) })
}
