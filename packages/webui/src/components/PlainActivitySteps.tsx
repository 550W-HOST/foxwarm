import { memo, useMemo } from 'react'
import { Check, CircleAlert, CircleSlash, LoaderCircle } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { plainActivitySteps, type PlainStepState } from './plainActivity'
import type { Message } from './chatShared'

const STATE = {
  done: { Icon: Check, tone: 'text-fw-success', key: 'timeline.plain.state.done', note: false },
  running: { Icon: LoaderCircle, tone: 'text-fw-accent', key: 'timeline.plain.state.running', note: false },
  failed: { Icon: CircleAlert, tone: 'text-fw-warning', key: 'timeline.plain.state.failed', note: true },
  unfinished: { Icon: CircleSlash, tone: 'text-fw-text-muted', key: 'timeline.plain.state.unfinished', note: true },
} as const satisfies Record<PlainStepState, unknown>

/** An Activity's plain steps (Simple mode): what was done, in order, and how each went. */
const PlainActivitySteps = memo(function PlainActivitySteps({ messages, live }: { messages: readonly Message[]; live: boolean }) {
  const { t } = useI18n()
  const steps = useMemo(() => plainActivitySteps(messages, live), [messages, live])
  if (!steps.length) return null
  return (
    <ol aria-label={t('timeline.plain.steps')} data-plain-steps className="my-1 flex min-w-0 list-none flex-col gap-1.5 pl-2">
      {steps.map(step => {
        const { Icon, tone, key, note } = STATE[step.state]
        return (
          <li key={step.key} data-plain-step={step.state} className="flex min-w-0 items-start gap-2 text-sm leading-5 text-fw-text">
            <Icon aria-hidden="true" className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${tone} ${step.state === 'running' ? 'motion-safe:animate-spin' : ''}`} />
            <span className="min-w-0 break-words">
              {step.text}
              {note ? <span className="ml-2 text-xs text-fw-text-muted">{t(key)}</span> : <span className="sr-only">{` · ${t(key)}`}</span>}
            </span>
          </li>
        )
      })}
    </ol>
  )
})

export default PlainActivitySteps
