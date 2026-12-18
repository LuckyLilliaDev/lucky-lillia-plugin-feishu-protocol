import type { CardActionTriggerEvent } from './types.js'

const KIND_KEY = '_llb_kind'

export function encodeCommandValue(text: string): Record<string, string> {
  return { [KIND_KEY]: 'cmd', text }
}

export function encodeActionValue(id: string): Record<string, string> {
  return { [KIND_KEY]: 'act', id }
}

/** Returns the command text if this card button callback originated from a Satori command button. */
export function decodeCommandButton(value: Record<string, any> | undefined): string | undefined {
  if (!value || value[KIND_KEY] !== 'cmd') return undefined
  return typeof value.text === 'string' && value.text ? value.text : undefined
}

/** Extracts Satori `button: { id, data? }` from a `card.action.trigger` event's `action` payload. */
export function decodeActionButton(action: CardActionTriggerEvent['action']): { id: string; data?: string } {
  const value = action?.value
  if (value && value[KIND_KEY] === 'act') {
    return { id: String(value.id ?? '') }
  }
  const id = String(value?.id ?? value?.action ?? action?.name ?? action?.tag ?? '')
  let data: string | undefined
  if (value && Object.keys(value).length > 0) {
    data = JSON.stringify(value)
  } else if (action?.option !== undefined) {
    data = String(action.option)
  } else if (action?.input_value !== undefined) {
    data = String(action.input_value)
  } else if (action?.form_value && Object.keys(action.form_value).length > 0) {
    data = JSON.stringify(action.form_value)
  }
  return data !== undefined ? { id, data } : { id }
}
