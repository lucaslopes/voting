import enUS from './locales/en-US.ts'
import ptBR from './locales/pt-BR.ts'
import { msg, render, type Catalog, type Message, type MessageKey, type MessageParams } from './messages.ts'

interface LocaleDefinition {
  label: string
  direction: 'ltr' | 'rtl'
  defaultCurrency: string
  messages: Catalog
}

export const locales = {
  'pt-BR': { label: 'Português (Brasil)', direction: 'ltr', defaultCurrency: 'BRL', messages: ptBR },
  'en-US': { label: 'English (US)', direction: 'ltr', defaultCurrency: 'USD', messages: enUS },
} satisfies Record<string, LocaleDefinition>

export type Locale = keyof typeof locales
export const defaultLocale: Locale = 'pt-BR'
export const supportedLocales = Object.keys(locales) as Locale[]

export function isLocale(value: string | null): value is Locale {
  return value !== null && Object.hasOwn(locales, value)
}

export function chooseLocale(saved: string | null, preferred: readonly string[]): Locale {
  if (isLocale(saved)) return saved
  for (const tag of preferred) {
    const language = tag.toLowerCase()
    const exact = supportedLocales.find((locale) => locale.toLowerCase() === language)
    if (exact) return exact
    const base = supportedLocales.find((locale) => locale.split('-')[0] === language.split('-')[0])
    if (base) return base
  }
  return defaultLocale
}

export function translateMessage(locale: Locale, message: Message): string {
  return render(locales[locale].messages, locale, message)
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  return translateMessage(locale, msg(key, params))
}

export function manifestFilename(locale: Locale): string {
  return locale === defaultLocale ? 'manifest.webmanifest' : `manifest-${locale}.webmanifest`
}
