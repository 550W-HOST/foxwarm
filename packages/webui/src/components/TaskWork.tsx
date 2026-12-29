import { useEffect, useMemo, useRef, useState } from 'react'
import { makeApiUrl } from '../config'
import type { SendKeyMode } from '../chatPreferences'
import { splitCommitMarkers, type CodeCommitTarget } from '../commitMarker'
import { useI18n } from '../i18n/react'
import { isMember } from '../memberAccess'
import { useSessionQuestions } from '../sessionQuestionsState'
import type { TaskSession } from '../taskSessions'
import type { TurnFile } from '../turnFiles'
import { useApprovalDock } from './ApprovalRuleForm'
import type { OpenCodeCommitHandler } from './CommitMarkerCard'
import type { OpenCodeFileHandler } from './CodeFileLink'
import { QuestionDockView, ownDockItems, type DockItem } from './QuestionCard'
import { BriefCommit } from './SessionBrief'
import { TurnFileList } from './TurnFilesLine'

/** How the page around the Tasks opens code, its send key, and the Sessions it knows to have open requests, as one comparable text. */
export interface TaskActions { onOpenCodeFile?: OpenCodeFileHandler; onOpenCodeCommit?: OpenCodeCommitHandler; sendKeyMode?: SendKeyMode; waitingSessions?: string }

/** The open questions and approvals of a Task's owner, answered in place. `beforeAnswer` rejects to send nothing. */
export function TaskQuestions({ session, beforeAnswer, isMobile, sendKeyMode }: { session: TaskSession; beforeAnswer: () => Promise<void>; isMobile: boolean; sendKeyMode?: SendKeyMode }) {
  const questions = useSessionQuestions(session.id, session.questions)
  const feedback = useApprovalDock(session.id, 'panel')
  const check = useRef(beforeAnswer)
  check.current = beforeAnswer
  const items = useMemo(() => ownDockItems(questions).map((item): DockItem => {
    const ownerLabel = session.name || session.id
    return item.kind === 'question'
      ? { ...item, ownerLabel, submit: item.submit && (async body => { await check.current(); await item.submit!(body) }) }
      : { ...item, ownerLabel, decide: item.decide && (async body => { await check.current(); return item.decide!(body) }) }
  }), [questions, session.name, session.id])
  return <div data-task-questions className="mb-4">
    {feedback.notice}
    {items.length > 0 && <QuestionDockView approvalDock={feedback} items={items} resetKey={session.id} isMobile={isMobile} sendKeyMode={sendKeyMode} uncapped />}
  </div>
}

/** A result as its text and the commits its markers name. */
export function splitTaskResult(result: string | null): { text: string; commits: CodeCommitTarget[] } {
  const segments = splitCommitMarkers(result ?? '')
  return {
    text: segments.flatMap(segment => segment.kind === 'markdown' ? [segment.text] : segment.kind === 'invalid' ? [segment.raw] : []).join('\n').trim(),
    commits: segments.flatMap(segment => segment.kind === 'commit' ? [segment.target] : []),
  }
}

type PeriodFiles = { sent: TurnFile[]; sentMore: boolean; changed: TurnFile[]; changedMore: boolean }

/** The commits a completed Task's result names, and the files its Sessions sent and changed while they worked on it. */
export function TaskDelivery({ taskId, commits, isMobile, onOpenCodeFile, onOpenCodeCommit }: { taskId: string; commits: CodeCommitTarget[]; isMobile: boolean } & TaskActions) {
  const { t } = useI18n()
  const [files, setFiles] = useState<PeriodFiles | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setFiles(null)
    setFailed(false)
    if (isMember()) return
    const controller = new AbortController()
    void fetch(makeApiUrl(`/tasks/${encodeURIComponent(taskId)}/files`), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      const value = await response.json() as PeriodFiles
      if (!controller.signal.aborted) setFiles(value)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [taskId])
  const list = { isMobile, onOpenCodeFile }
  return <>
    {commits.length > 0 && <section data-task-delivery className="mt-5">
      <h4 className="mb-1 text-sm font-semibold">{t('tasks.delivery.title')}</h4>
      <ul className="m-0 list-none p-0">{commits.map((target, index) => <li key={index} className="flex min-h-7 min-w-0 items-center gap-2 text-xs">
        <BriefCommit target={target} onOpen={onOpenCodeCommit} /><span className="min-w-0 truncate text-fw-text-subtle" title={target.path}>{target.path.split('/').filter(Boolean).pop()}</span>
      </li>)}</ul>
    </section>}
    {!!files?.sent.length && <section data-task-sent className="mt-5">
      <h4 className="mb-1 text-sm font-semibold">{t('tasks.sent.title')}</h4>
      <div className="-mx-2"><TurnFileList key={taskId} files={files.sent} plain note={files.sentMore ? t('tasks.files.latest', { count: files.sent.length }) : undefined} {...list} /></div>
    </section>}
    {!!files?.changed.length && <section data-task-changed className="mt-5">
      <h4 className="mb-1 text-sm font-semibold">{t('tasks.changed.title')}</h4>
      <div className="-mx-2"><TurnFileList key={taskId} files={files.changed} note={files.changedMore ? t('timeline.changed.noteLatest', { count: files.changed.length }) : t('timeline.changed.note')} {...list} /></div>
    </section>}
    {failed && <p role="alert" className="mt-5 text-xs text-fw-text-muted">{t('tasks.changed.failed')}</p>}
  </>
}
