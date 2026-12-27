import { useMemo } from 'react'
import { useApprovalFeedback } from './ApprovalRuleForm'
import { QuestionDockView, ownDockItems, type DockItem } from './QuestionCard'
import ProgressCards, { progressCardName } from './ProgressCards'
import { useSessionQuestionsContext } from '../sessionQuestionsState'
import { submitQuestionAnswer, type QuestionAnswerBody } from '../sessionQuestions'
import { submitApprovalDecision, type ApprovalDecisionBody } from '../sessionApprovals'
import { clearQuestionAnswerDraft } from '../questionAnswerDrafts'
import type { CardMemory, SubtreeSession, TopicSubtree } from '../simpleTopic'
import type { SendKeyMode } from '../chatPreferences'
import { useI18n } from '../i18n/react'

/**
 * The topic's dock items: its own from its question state (so timeline cards can open them),
 * then those of its descendants from the subtree read, each labelled with its owner. Answers and
 * decisions go to the owning Session's own routes.
 */
export function topicDockItems(own: DockItem[], subtree: TopicSubtree | null, untitled: string, onChanged: () => void): DockItem[] {
  const children: DockItem[] = []
  for (const group of subtree?.requests ?? []) {
    if (group.sessionId === subtree?.sessionId) continue
    const sessionId = group.sessionId
    const known = subtree?.sessions.find(session => session.id === sessionId)
    const ownerLabel = group.displayName?.trim() || (known ? progressCardName(known, untitled) : untitled)
    const waiting = new Set(group.waitingQuestionIds ?? [])
    for (const record of group.approvals) children.push({
      kind: 'approval', id: record.id, record, sessionId, waiting: true, ownerLabel,
      decide: async (body: ApprovalDecisionBody) => { try { return await submitApprovalDecision(sessionId, record.id, body) } finally { onChanged() } },
    })
    for (const record of group.questions) children.push({
      kind: 'question', id: record.id, record, sessionId, waiting: waiting.has(record.id), ownerLabel,
      submit: async (body: QuestionAnswerBody) => {
        try {
          await submitQuestionAnswer(sessionId, record.id, body)
          clearQuestionAnswerDraft(sessionId, record.id)
        } finally { onChanged() }
      },
    })
  }
  // Approvals hold work up, so they lead; then waited questions; the topic's own requests first within each.
  const rank = (item: DockItem) => item.kind === 'approval' ? 0 : item.waiting ? 1 : 2
  return [...own, ...children].map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(entry => entry.item)
}

/**
 * Above simple mode's input: the background work cards, then one dock for the questions and
 * approvals of the topic and all its background work.
 */
export default function SimpleTopicPanel({ subtree, onChanged, onOpenChild, openChildId, cardMemory, isMobile, sendKeyMode }: {
  subtree: TopicSubtree | null
  onChanged: () => void
  onOpenChild: (session: SubtreeSession) => void
  openChildId: string | null
  cardMemory?: CardMemory
  isMobile: boolean
  sendKeyMode: SendKeyMode
}) {
  const { t } = useI18n()
  const questions = useSessionQuestionsContext()
  const feedback = useApprovalFeedback(questions?.sessionId)
  const untitled = t('simple.background.untitled')
  const items = useMemo(() => topicDockItems(ownDockItems(questions), subtree, untitled, onChanged), [questions, subtree, untitled, onChanged])
  return (
    <>
      <ProgressCards sessions={subtree?.sessions ?? []} selectedId={openChildId} memory={cardMemory} onOpen={onOpenChild} />
      {feedback.notice}
      <QuestionDockView onRuleFailure={feedback.failed} items={items} resetKey={questions?.sessionId} isMobile={isMobile} sendKeyMode={sendKeyMode} simple />
    </>
  )
}
