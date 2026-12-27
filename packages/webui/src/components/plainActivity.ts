import { t } from '../i18n/core'

/**
 * Simple mode's reading of an Activity: one plain step per call the Activity summary counts, in
 * order, with how it went. A step says what the call states about itself (its `summary`, a wait's
 * reason), otherwise what kind of thing it did; tool names, arguments, reasoning, usage and
 * internal messages stay out. Display only: history and the full timeline are unchanged.
 */
export type PlainStepState = 'done' | 'running' | 'failed' | 'unfinished'

export interface PlainStep {
  readonly seq: number
  readonly key: string
  readonly text: string
  readonly state: PlainStepState
}

export type PlainActivityPhraseKey =
  | 'read' | 'readFile' | 'change' | 'changeFiles'
  | 'command' | 'question' | 'wait' | 'handBack' | 'progressNote'
  | 'message' | 'background' | 'image' | 'other'
  | 'search' | 'webSearch' | 'openPage'

/** A server step's safe text: the call's own summary, or a phrase with a file name, query or site. */
export type PlainActivityStepText =
  | { readonly summary: string }
  | { readonly key: PlainActivityPhraseKey; readonly name?: string; readonly query?: string; readonly site?: string }

/** One Simple-mode step projected by the server; its copy is localized in the browser. */
export interface PlainActivityStep {
  readonly seq: number
  readonly partIndex?: number
  readonly key: string
  readonly id?: string
  readonly state: PlainStepState
  readonly text: PlainActivityStepText
}

/** A server-projected step's local text, using the existing Simple-mode copy and placeholders. */
export function plainActivityStepText(step: PlainActivityStep): string {
  const text = step.text
  if ('summary' in text) return text.summary
  const name = text.name ?? ''
  const query = text.query ?? ''
  const site = text.site ?? ''
  switch (text.key) {
    case 'read': return name ? t('timeline.plain.read', { name }) : t('timeline.plain.readFile')
    case 'readFile': return t('timeline.plain.readFile')
    case 'change': return name ? t('timeline.plain.change', { name }) : t('timeline.plain.changeFiles')
    case 'changeFiles': return t('timeline.plain.changeFiles')
    case 'command': return t('timeline.plain.command')
    case 'question': return t('timeline.plain.question')
    case 'wait': return t('timeline.plain.wait')
    case 'handBack': return t('timeline.plain.handBack')
    case 'progressNote': return t('timeline.plain.progressNote')
    case 'message': return t('timeline.plain.message')
    case 'background': return t('timeline.plain.background')
    case 'image': return t('timeline.plain.image')
    case 'search': return query ? t('timeline.plain.search', { query }) : t('timeline.plain.webSearch')
    case 'webSearch': return t('timeline.plain.webSearch')
    case 'openPage': return t('timeline.plain.openPage', { site })
    case 'other': return t('timeline.plain.other')
    default: return t('timeline.plain.other')
  }
}
