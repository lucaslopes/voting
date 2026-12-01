import enUS from './locales/en-US.ts'
import { formatNumber } from './format.ts'

export type MessageKey = keyof typeof enUS
export type PluralTranslation = { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>
export type Catalog = Record<MessageKey, string | PluralTranslation>
export type MessageValue = string | number | Message
export type MessageParams = Readonly<Record<string, MessageValue>>

/** Plain data so a message can be kept in state or sent by a Web Worker. */
export interface Message {
  key: MessageKey
  params?: MessageParams
}

export function msg(key: MessageKey, params?: MessageParams): Message {
  return params ? { key, params } : { key }
}

export const placeholders = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

export function render(catalog: Catalog, locale: string, message: Message): string {
  const entry = catalog[message.key]
  const { count } = message.params ?? {}
  const text = typeof entry === 'string' ? entry : selectPlural(entry, count, locale)
  return text.replace(placeholders, (token, key: string) => {
    const value = message.params?.[key]
    if (typeof value === 'number') return formatNumber(locale, value)
    if (typeof value === 'object') return render(catalog, locale, value)
    return value ?? token
  })
}

function selectPlural(entry: PluralTranslation, count: MessageValue | undefined, locale: string): string {
  if (typeof count !== 'number') return entry.other
  if (count === 0 && entry.zero) return entry.zero
  return entry[new Intl.PluralRules(locale).select(count)] ?? entry.other
}

/** Keep machine-facing errors independent of the current UI language. */
export class MessageError extends Error {
  readonly detail: Message

  constructor(detail: Message) {
    super(render(enUS, 'en-US', detail))
    this.name = 'MessageError'
    this.detail = detail
  }
}

export function fault(key: MessageKey, params?: MessageParams): MessageError {
  return new MessageError(msg(key, params))
}

export function errorDetail(error: unknown, fallback: MessageKey): Message {
  if (error instanceof MessageError) return error.detail
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    if (error.name === 'QuotaExceededError') return msg('error.storageFull')
    if (error.name === 'SecurityError') return msg('error.storageDenied')
  }
  return msg(fallback)
}
