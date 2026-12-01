import type { Profile } from '@/types'
import { msg } from '@/i18n/messages'
import { nowIso, randomId, requireEmail, requireText } from './validation'

const PROFILE_COLORS = ['#527b64', '#cfab60', '#788bc0', '#b67a85', '#67a8a3', '#af93bd', '#a4ad63', '#d39364']

export function createProfile(name: string, email: string): Profile {
  const cleanName = requireText(name, msg('field.displayName'), { max: 80 })
  const cleanEmail = requireEmail(email)
  return {
    id: randomId(),
    email: cleanEmail,
    name: cleanName,
    created_at: nowIso(),
    color: PROFILE_COLORS[Math.floor(Math.random() * PROFILE_COLORS.length)],
  }
}

export function defaultProfile(): Profile {
  return createProfile('You', 'you@localhost')
}

export function profileInitials(profile: Profile): string {
  return profile.name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
}
