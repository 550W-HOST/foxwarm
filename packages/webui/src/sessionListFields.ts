import { useEffect, useState } from 'react'
import {
  getSessionRuntimeActivity,
  getSessionRuntimeStateName,
  getSessionRuntimeSummary,
  getSessionRuntimeTone,
  getSessionWaitReason,
  type SessionRuntimeState,
  type SessionRuntimeStateName,
} from './sessionRuntimeState'
import { getSessionQuestionAttention, questionAttentionLabel, type SessionQuestionsProjection } from './sessionQuestions'
import { formatDuration, t } from './i18n'
import { platformFailureText } from './sessionNotices'

export const SESSION_LIST_DETAILED_FIELDS = [
  'model',
  'node',
  'cwd',
  'cost',
  'runningExecs',
  'children',
  'sessionId',
] as const

export type SessionListDetailedField = (typeof SESSION_LIST_DETAILED_FIELDS)[number]

/** Detailed-row options: the Status line toggle and the Field line fields, stored together. */
export const SESSION_LIST_DETAILED_OPTIONS = ['status', ...SESSION_LIST_DETAILED_FIELDS] as const

export type SessionListDetailedOption = (typeof SESSION_LIST_DETAILED_OPTIONS)[number]

export type SessionListDetailedFields = Record<SessionListDetailedOption, boolean>

// Detailed rows start with the state, the model and the children; Node, cost and the rest are opt-in.
export const DEFAULT_SESSION_LIST_DETAILED_FIELDS: Readonly<SessionListDetailedFields> = {
  status: true,
  model: true,
  node: false,
  cwd: false,
  cost: false,
  runningExecs: false,
  children: true,
  sessionId: false,
}

export const SESSION_LIST_DETAILED_FIELD_LABEL_KEYS = {
  status: 'sessionList.field.status',
  model: 'sessionList.field.model',
  node: 'sessionList.field.node',
  cwd: 'sessionList.field.cwd',
  cost: 'sessionList.field.cost',
  runningExecs: 'sessionList.field.runningExecs',
  children: 'sessionList.field.children',
  sessionId: 'sessionList.field.sessionId',
} as const satisfies Record<SessionListDetailedOption, string>

export const SESSION_LIST_DETAILED_FIELDS_KEY = 'foxwarm_session_list_detailed_fields_v1'
const CHANGE_EVENT = 'foxwarm:session-list-detailed-fields'

export function loadSessionListDetailedFields(storage?: Pick<Storage, 'getItem'>): SessionListDetailedFields {
  const defaults: SessionListDetailedFields = { ...DEFAULT_SESSION_LIST_DETAILED_FIELDS }
  try {
    const raw = (storage ?? localStorage).getItem(SESSION_LIST_DETAILED_FIELDS_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults
    // Selections saved before an option existed keep that option's default.
    for (const field of SESSION_LIST_DETAILED_OPTIONS) {
      if (typeof (parsed as Record<string, unknown>)[field] === 'boolean') {
        defaults[field] = (parsed as Record<string, boolean>)[field]
      }
    }
    return defaults
  } catch {
    return defaults
  }
}

export function saveSessionListDetailedFields(
  fields: SessionListDetailedFields,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    ;(storage ?? localStorage).setItem(SESSION_LIST_DETAILED_FIELDS_KEY, JSON.stringify(fields))
  } catch {
    /* Still works for this page when storage is unavailable. */
  }
}

/** Browser-local Detailed-row field selection, synchronized across tabs and mounted roots. */
export function useSessionListDetailedFields(): [
  SessionListDetailedFields,
  (field: SessionListDetailedOption) => void,
] {
  const [fields, setFields] = useState<SessionListDetailedFields>(loadSessionListDetailedFields)
  useEffect(() => {
    const onChange = (event: Event) => {
      if (event instanceof StorageEvent) {
        if (event.key === null || event.key === SESSION_LIST_DETAILED_FIELDS_KEY) {
          setFields(loadSessionListDetailedFields())
        }
      } else {
        setFields((event as CustomEvent<SessionListDetailedFields>).detail)
      }
    }
    window.addEventListener('storage', onChange)
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => {
      window.removeEventListener('storage', onChange)
      window.removeEventListener(CHANGE_EVENT, onChange)
    }
  }, [])
  return [
    fields,
    (field: SessionListDetailedOption) => {
      const next: SessionListDetailedFields = { ...fields, [field]: !fields[field] }
      saveSessionListDetailedFields(next)
      setFields(next)
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }))
    },
  ]
}

export function formatElapsedDuration(startedAt: number, now = Date.now()): string {
  return formatDuration(now - startedAt)
}

export interface DetailedRowSessionLike {
  busy?: boolean
  busyStartedAt?: number | null
  queueLength?: number
  runtimeState?: SessionRuntimeState
  questions?: SessionQuestionsProjection
  lastReplyExcerpt?: string | null
  model?: string | null
  modelKey?: string
  defaultModelKey?: string
  runningExecs?: number
}

export type DetailedRowStatus =
  | {
      kind: 'question-waiting'
      label: string
      title?: string
      tone: 'warning'
    }
  | {
      kind: 'llm-failed'
      label: string
      title?: string
      tone: 'danger'
    }
  | {
      kind: 'runtime'
      state: SessionRuntimeStateName
      label: string
      /** The label is the owner's live activity. */
      isActivity: boolean
      /** The label is an explicit wait's stated reason. */
      isWaitReason: boolean
      /** The runtime summary, which the label may replace; it leads the title and accessible text. */
      summary: string
      title?: string
      tone: 'accent' | 'special' | 'warning' | 'danger' | 'muted'
      elapsed: string | null
      queued: number
    }
  | {
      kind: 'queued'
      label: string
      queued: number
      tone: 'warning'
    }
  | {
      kind: 'excerpt'
      text: string
      tone: 'muted'
    }

function existingQuestionText(questions: SessionQuestionsProjection | undefined): string | null {
  if (!questions || typeof questions !== 'object') return null
  const candidate = questions as SessionQuestionsProjection & { text?: unknown; question?: unknown }
  if (typeof candidate.text === 'string' && candidate.text.trim()) return candidate.text.trim()
  if (typeof candidate.question === 'string' && candidate.question.trim()) return candidate.question.trim()
  return null
}

/**
 * Resolves the single Detailed-row status line in strict priority order:
 * 1. question or tool approval waiting on the user
 * 2. llm-failed
 * 3. running, compacting, or waiting (with elapsed busyStartedAt and optional queued count); the
 *    live activity or a wait's stated reason replaces the runtime summary, which leads the title
 * 4. queued while idle
 * 5. idle last reply excerpt (or null when none)
 */
export function resolveDetailedRowStatus(
  session: DetailedRowSessionLike,
  now = Date.now(),
): DetailedRowStatus | null {
  const runtimeStateName = getSessionRuntimeStateName(session)
  const questionAttention = getSessionQuestionAttention(session)
  const pendingApproval = session.runtimeState?.tool?.approval?.status === 'pending'
  const waitingQuestion =
    runtimeStateName === 'waiting' && session.runtimeState?.waiting?.waitingFor === 'question'

  if (questionAttention === 'waiting' || pendingApproval || waitingQuestion) {
    const label =
      questionAttention === 'waiting'
        ? existingQuestionText(session.questions) ||
          questionAttentionLabel('waiting', session.questions?.open, session.questions?.approvals)
        : pendingApproval
          ? getSessionRuntimeSummary(session)
          : t('sessionRow.question.waiting')
    const title = session.runtimeState?.note || undefined
    return { kind: 'question-waiting', label, title, tone: 'warning' }
  }

  if (runtimeStateName === 'llm-failed' || session.runtimeState?.retry?.final) {
    return {
      kind: 'llm-failed',
      label: getSessionRuntimeSummary(session),
      title: platformFailureText(session.runtimeState?.retry) || session.runtimeState?.retry?.reason || session.runtimeState?.note || undefined,
      tone: 'danger',
    }
  }

  const showRuntime = session.runtimeState
    ? runtimeStateName !== 'idle' || !!session.runtimeState.compaction || !!session.runtimeState.processing
    : !!session.busy

  const queued = Math.max(0, Number(session.runtimeState?.queueLength ?? session.queueLength ?? 0))

  if (showRuntime) {
    const runtimeSummary = getSessionRuntimeSummary(session)
    const runtimeActivity = getSessionRuntimeActivity(session)
    const waitReason = runtimeActivity ? undefined : getSessionWaitReason(session)
    const caption = runtimeActivity ?? waitReason
    const runtimeNote = session.runtimeState?.note ? ` · ${session.runtimeState.note}` : ''
    const title = caption
      ? `${runtimeSummary} · ${caption}${runtimeNote}`
      : session.runtimeState?.note || undefined
    const isWaiting = runtimeStateName === 'waiting'
    const elapsed =
      !isWaiting && typeof session.busyStartedAt === 'number' && Number.isFinite(session.busyStartedAt) && session.busyStartedAt > 0
        ? formatElapsedDuration(session.busyStartedAt, now)
        : null
    return {
      kind: 'runtime',
      state: runtimeStateName,
      label: caption ?? runtimeSummary,
      isActivity: !!runtimeActivity,
      isWaitReason: !!waitReason,
      summary: runtimeSummary,
      title,
      tone: getSessionRuntimeTone(session),
      elapsed,
      queued,
    }
  }

  if (queued > 0) {
    return { kind: 'queued', label: t('sessionRow.queued', { count: queued }), queued, tone: 'warning' }
  }

  const excerpt = session.lastReplyExcerpt?.trim()
  if (excerpt) {
    return { kind: 'excerpt', text: excerpt, tone: 'muted' }
  }

  return null
}

export function getDetailedRowModelKey(session: DetailedRowSessionLike): string | null {
  const value =
    session.runtimeState?.active?.modelKey ||
    session.modelKey ||
    session.model ||
    session.defaultModelKey ||
    ''
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function formatRunningCommandsLabel(count: number | undefined): string | null {
  if (!count || count <= 0) return null
  return t('sessionRow.runningCommands', { count })
}
