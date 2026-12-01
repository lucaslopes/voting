export function formatNumber(locale: string, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value)
}

export function formatDecimal(locale: string, value: number, digits: number): string {
  return formatNumber(locale, value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function formatPercent(locale: string, ratio: number, digits = 1): string {
  return formatNumber(locale, ratio, { style: 'percent', minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function formatMoney(locale: string, value: number, currency: string, options?: Intl.NumberFormatOptions): string {
  return formatNumber(locale, value, { style: 'currency', currency, ...options })
}

export function formatDate(locale: string, value: string | null): string {
  const date = value ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date)
}

export function formatList(locale: string, values: string[]): string {
  return new Intl.ListFormat(locale).format(values)
}
