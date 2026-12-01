import { fault } from '@/i18n/messages'

export function downloadJson(value: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function readJsonFile(file: File, maxBytes: number): Promise<unknown> {
  if (file.size > maxBytes) {
    throw fault('error.fileTooLarge', { limit: Math.round(maxBytes / 1000) })
  }
  const text = await file.text()
  try {
    return JSON.parse(text)
  } catch {
    throw fault('error.invalidJson')
  }
}

export function pickFile(accept = 'application/json,.json'): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.addEventListener(
      'change',
      () => {
        resolve(input.files?.[0] ?? null)
      },
      { once: true },
    )
    input.addEventListener('cancel', () => resolve(null), { once: true })
    input.click()
  })
}
