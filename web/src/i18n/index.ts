import { readonly, ref, watch } from 'vue'
import {
  chooseLocale, defaultLocale, isLocale, locales, manifestFilename, translate, translateMessage, type Locale,
} from './catalogs'
import type { Message, MessageKey, MessageParams } from './messages'
import { formatDate, formatDecimal, formatMoney, formatNumber, formatPercent } from './format'

const preferenceKey = 'common-ground-language'
const activeLocale = ref<Locale>(defaultLocale)

export function initializeLocale(): void {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(preferenceKey)
  } catch {
    // The browser's preference still works if it blocks storage.
  }
  activeLocale.value = chooseLocale(saved, navigator.languages?.length ? navigator.languages : [navigator.language])
  watch(activeLocale, (locale) => {
    document.documentElement.lang = locale
    document.documentElement.dir = locales[locale].direction
    document.title = translate(locale, 'meta.title')
    document.querySelector('meta[name="description"]')?.setAttribute('content', translate(locale, 'meta.description'))
    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')
    if (manifest) manifest.href = new URL(manifestFilename(locale), manifest.href).href
  }, { immediate: true, flush: 'sync' })
}

function setLocale(locale: string): void {
  if (!isLocale(locale)) return
  activeLocale.value = locale
  try {
    localStorage.setItem(preferenceKey, locale)
  } catch {
    // The choice remains active for this tab.
  }
}

const locale = readonly(activeLocale)

export function useI18n() {
  return {
    locale, setLocale,
    number: (value: number, options?: Intl.NumberFormatOptions) => formatNumber(activeLocale.value, value, options),
    decimal: (value: number, digits: number) => formatDecimal(activeLocale.value, value, digits),
    percent: (ratio: number, digits = 1) => formatPercent(activeLocale.value, ratio, digits),
    share: (value: number, digits = 2) => formatPercent(activeLocale.value, value / 100, digits),
    money: (value: number, currency: string, options?: Intl.NumberFormatOptions) => formatMoney(activeLocale.value, value, currency, options),
    shortDate: (value: string | null) => formatDate(activeLocale.value, value),
    t: (key: MessageKey, params?: MessageParams) => translate(activeLocale.value, key, params),
    text: (message: Message) => translateMessage(activeLocale.value, message),
  }
}
