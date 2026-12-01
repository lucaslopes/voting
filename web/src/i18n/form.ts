import { msg, type Message } from './messages'

/** Keep native constraints and focus, while showing feedback in the site's language. */
export function formIssue(event: SubmitEvent): Message | null {
  const form = event.currentTarget as HTMLFormElement
  for (const control of form.elements) {
    if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)) continue
    if (!control.willValidate || control.validity.valid) continue
    control.focus()
    const { validity } = control
    if (validity.valueMissing) return msg('form.required')
    if (control instanceof HTMLInputElement) {
      if (control.type === 'email') return msg('validation.email', { field: msg('field.email') })
      if (validity.patternMismatch && control.name === 'currency') return msg('validation.currency')
      if (validity.rangeUnderflow) return msg('form.minimum', { value: Number(control.min) })
      if (validity.rangeOverflow) return msg('form.maximum', { value: Number(control.max) })
      if (validity.stepMismatch || validity.badInput) return msg('form.numeric')
    }
    return msg('form.invalid')
  }
  return null
}
