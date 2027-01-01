import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, LoaderCircle } from 'lucide-react'
import ChatTimeline from './ChatTimeline'
import DiffPreview from './DiffPreview'
import EmptyState from './EmptyState'
import { ProposalChip, ProposalText, ProposalTitle, proposalBasisLabel, proposalStatusLabel, reviewOutcomeDetail, runKindLabel, runStatusLabel } from './proposalLabels'
import type { Message } from './chatShared'
import { formatCompactCount, formatCount, formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { formatCompactDuration } from '../usageTiming'
import { formatUsdCost } from '../usageCost'
import { proposalsApi, useProposalRead, type ProcessAnswer, type ProcessBatch, type ProcessEntry, type ProcessPage, type ProcessPart, type ReviewRunDetail } from '../proposals'

const POLL_MS = 2500

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const records = (value: unknown) => Array.isArray(value) ? value.map(record) : []
const text = (value: unknown) => typeof value === 'string' ? value : ''

function Disclosure({ label, meta, children, defaultOpen = false, data }: { label: ReactNode; meta?: ReactNode; children: () => ReactNode; defaultOpen?: boolean; data?: string }) {
  const [open, setOpen] = useState(defaultOpen)
  return <div className="review-run-disclosure" data-review-part={data}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={14} aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{label}</span>{meta && <span className="review-run-meta">{meta}</span>}
    </button>
    {open && <div className="review-run-disclosure-body">{children()}</div>}
  </div>
}

/** One long part of what was sent, fetched when it opens and page by page. */
function PartText({ runId, batch, part }: { runId: string; batch: number; part: string }) {
  const { t } = useI18n()
  const [value, setValue] = useState('')
  const [next, setNext] = useState<number | null>(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const load = useCallback(async (offset: number) => {
    setLoading(true); setError('')
    try {
      const page = await proposalsApi.runText(runId, batch, part, offset)
      if (!mounted.current) return
      setValue(current => offset === 0 ? page.text : current + page.text)
      setNext(page.next)
    } catch (cause) {
      if (mounted.current) setError(errorText(cause))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [runId, batch, part])
  useEffect(() => { mounted.current = true; void load(0); return () => { mounted.current = false } }, [load])
  return <>
    {value && <pre className="proposals-pre" data-review-part-text>{value}</pre>}
    {error && <p role="alert" className="text-fw-small text-fw-danger">{error}</p>}
    {loading ? <p role="status" className="text-fw-small text-fw-text-muted">{t('common.loading')}</p>
      : next !== null && <button type="button" className="proposals-link" data-review-part-more onClick={() => void load(next)}>{error ? t('common.retry') : t('proposals.process.showMore')}</button>}
  </>
}

const partLabels = {
  task: 'proposals.process.part.task',
  agents: 'proposals.process.part.agents',
  proposals: 'proposals.process.part.proposals',
  facts: 'proposals.process.part.facts',
  answer: 'proposals.process.part.answer',
  system: 'proposals.process.part.system',
  tools: 'proposals.process.part.tools',
} as const

function Parts({ runId, batch, parts }: { runId: string; batch: number; parts: ProcessPart[] }) {
  const { t } = useI18n()
  return <section className="review-run-card" data-review-parts>
    <h4>{t('proposals.process.sent')}</h4>
    {parts.map(part => <Disclosure key={part.id} data={part.id} label={part.id in partLabels ? t(partLabels[part.id as keyof typeof partLabels]) : part.id}
      meta={part.count === undefined ? t('proposals.process.characters', { count: part.characters, value: formatCompactCount(part.characters) }) : t('proposals.process.tools', { count: part.count, value: formatCount(part.count) })}>
      {() => <PartText runId={runId} batch={batch} part={part.id} />}
    </Disclosure>)}
  </section>
}

function AnswerProposal({ value }: { value: Record<string, unknown> }) {
  const { t } = useI18n()
  const target = record(value.target)
  const quote = text(value.quote)
  const edits = records(value.edits)
  const path = text(target.file) || text(target.path) || undefined
  const subject = {
    kind: text(value.kind),
    target: Object.fromEntries(Object.entries(target).map(([key, item]) => [key, text(item)])),
    edits: edits.map(edit => ({ oldText: text(edit.oldText), newText: text(edit.newText) })),
    creates: value.create === true,
  }
  const basis = proposalBasisLabel(text(value.basis))
  return <li className="review-run-proposal">
    <p className="proposals-row-title"><ProposalTitle proposal={subject} /></p>
    <p><ProposalText text={text(value.rule)} /></p>
    {(basis || quote) && <p className="review-run-meta">{basis}{basis && quote && ' · '}{quote && t('proposals.quote', { text: quote })}</p>}
    {text(value.reason) && <p><ProposalText text={text(value.reason)} /></p>}
    {text(value.details) && <p className="whitespace-pre-wrap">{text(value.details)}</p>}
    {(edits.length > 0 || text(value.content)) && <Disclosure label={t('proposals.detail.changes')}>
      {() => edits.length > 0
        ? edits.map((edit, index) => <div key={index} className="proposals-diff"><DiffPreview oldText={text(edit.oldText)} newText={text(edit.newText)} diffViewMode="unified" filePath={path} /></div>)
        : <div className="proposals-diff"><DiffPreview oldText="" newText={text(value.content)} diffViewMode="unified" filePath={path} /></div>}
    </Disclosure>}
  </li>
}

function Decisions({ entries, reason, facts }: { entries: Record<string, unknown>[]; reason: 'where' | 'reason'; facts: Record<string, string> }) {
  return <ul className="review-run-decisions">{entries.map((entry, index) => <li key={index}>
    <p className="font-medium"><ProposalText text={text(entry[reason])} /></p>
    <ul>{(Array.isArray(entry.facts) ? entry.facts : []).map((item, position) => {
      const hash = text(item).replace(/^fact:/, '')
      return <li key={position}><ProposalText text={facts[hash] ?? hash} /></li>
    })}</ul>
  </li>)}</ul>
}

const factCount = (entries: Record<string, unknown>[]) => entries.reduce((total, entry) => total + (Array.isArray(entry.facts) ? entry.facts.length : 0), 0)

/** The model's answer in words; the original stays one step away. */
function Answer({ entry, returned }: { entry: Extract<ProcessEntry, { type: 'answer' }>; returned: boolean }) {
  const { t } = useI18n()
  const answer: ProcessAnswer | null = entry.answer ?? null
  const proposals = records(answer?.proposals)
  const covered = records(answer?.covered)
  const dropped = records(answer?.dropped)
  const none = text(answer?.none)
  return <section className="review-run-card" data-review-answer={returned ? 'returned' : 'final'}>
    <h4>{returned ? t('proposals.process.answerReturned') : t('proposals.process.answer')}</h4>
    {!entry.text ? <p className="text-fw-text-muted">{t('proposals.run.reason.noAnswer')}</p>
      : !answer ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
      : <>
        {proposals.length > 0
          ? <ul className="review-run-proposals">{proposals.map((value, index) => <AnswerProposal key={index} value={value} />)}</ul>
          : <p>{none || t('proposals.process.noProposals')}</p>}
        {covered.length > 0 && <Disclosure data="covered" label={t('proposals.process.covered')} meta={formatCount(factCount(covered))}>{() => <Decisions entries={covered} reason="where" facts={entry.facts} />}</Disclosure>}
        {dropped.length > 0 && <Disclosure data="dropped" label={t('proposals.process.dropped')} meta={formatCount(factCount(dropped))}>{() => <Decisions entries={dropped} reason="reason" facts={entry.facts} />}</Disclosure>}
        <Disclosure data="original" label={t('proposals.process.original')}>{() => <pre className="proposals-pre">{entry.text}</pre>}</Disclosure>
      </>}
  </section>
}

type Segment = { key: number; messages: Message[]; clipped: boolean } | { key: number; entry: Exclude<ProcessEntry, { type: 'message' }>; returned: boolean; repeats: number }

function segments(entries: ProcessEntry[]): Segment[] {
  const result: Segment[] = []
  entries.forEach((entry, index) => {
    const previous = result[result.length - 1]
    // A request retried after the same error reads as one failure.
    if (entry.type === 'failure' && previous && 'entry' in previous && previous.entry.type === 'failure'
      && previous.entry.cancelled === entry.cancelled && previous.entry.model === entry.model && previous.entry.message === entry.message) {
      previous.repeats += 1
      previous.returned = index < entries.length - 1
      return
    }
    if (entry.type !== 'message') {
      result.push({ key: index, entry, returned: index < entries.length - 1, repeats: 1 })
      return
    }
    if (previous && 'messages' in previous) { previous.messages.push(entry.message); previous.clipped ||= !!entry.clipped }
    else result.push({ key: index, messages: [entry.message], clipped: !!entry.clipped })
  })
  return result
}

function BatchBody({ run, index, phone, onOpenSession }: { run: ReviewRunDetail; index: number; phone: boolean; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useI18n()
  const [page, setPage] = useState<ProcessPage | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const id = run.id
  const load = useCallback(async (after: number) => {
    abort.current?.abort()
    const controller = abort.current = new AbortController()
    setLoading(true)
    try {
      const next = await proposalsApi.runBatch(id, index, after, controller.signal)
      if (controller.signal.aborted) return
      setError('')
      setPage(current => after === 0 || !current ? next : { ...current, ...next, entries: next.entries.length ? [...current.entries, ...next.entries] : current.entries })
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause))
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [id, index])
  useEffect(() => { void load(0); return () => abort.current?.abort() }, [load])
  // While the run continues, finished requests are added where the page ends.
  useEffect(() => {
    if (!page?.running || loading || error) return
    const timer = window.setTimeout(() => void load(page.next), page.more ? 0 : POLL_MS)
    return () => window.clearTimeout(timer)
  }, [page, loading, error, load])
  const entries = page?.entries
  const shown = useMemo(() => segments(entries ?? []), [entries])

  if (!page) return error
    ? <p role="alert" className="text-fw-small text-fw-danger">{error} <button type="button" className="proposals-link" onClick={() => void load(0)}>{t('common.retry')}</button></p>
    : <p role="status" className="text-fw-small text-fw-text-muted">{t('common.loading')}</p>
  if (page.unreadable) return <p role="alert" className="proposals-banner" data-tone="warning">{t('proposals.process.unreadable')}</p>
  return <div className="space-y-3">
    {!!page.history && <p className="proposals-banner" data-review-history>{t('proposals.process.history', { count: page.history, value: formatCount(page.history) })}
      {run.sessionId && onOpenSession && <> <button type="button" className="proposals-link" onClick={() => onOpenSession(run.sessionId!)}>{t('proposals.process.openSession')}</button></>}</p>}
    {page.parts && <Parts runId={id} batch={index} parts={page.parts} />}
    {shown.map(segment => 'messages' in segment
      ? <div key={segment.key} data-review-conversation>
        <ChatTimeline sessionId={run.sessionId || ''} messages={segment.messages} isMobile={phone} timelineView="detailed" showUsageBadge showTimeDividers={false} />
        {segment.clipped && <p className="review-run-meta mt-1">{t('proposals.process.clipped')}</p>}
      </div>
      : segment.entry.type === 'answer' ? <Answer key={segment.key} entry={segment.entry} returned={segment.returned} />
      : segment.entry.type === 'failure' ? <p key={segment.key} className="proposals-banner" data-tone={segment.entry.cancelled ? undefined : segment.returned ? 'warning' : 'danger'} data-review-failure={segment.entry.cancelled ? 'cancelled' : 'failed'}>
        {segment.entry.cancelled ? t('proposals.process.requestCancelled') : segment.repeats > 1 ? t('proposals.process.requestFailedTimes', { count: segment.repeats }) : t('proposals.process.requestFailed')} · {segment.entry.model}
        {!segment.entry.cancelled && segment.entry.message && <span className="mt-1 block whitespace-pre-wrap [overflow-wrap:anywhere]">{segment.entry.message}</span>}</p>
      : <p key={segment.key} className="proposals-banner" data-review-missing>{t('proposals.process.requestMissing')}</p>)}
    {error && <p role="alert" className="text-fw-small text-fw-danger">{error} <button type="button" className="proposals-link" onClick={() => void load(page.next)}>{t('common.retry')}</button></p>}
    {page.running ? <p role="status" data-review-waiting className="flex items-center gap-2 text-fw-small text-fw-text-muted"><LoaderCircle size={14} className="animate-spin" aria-hidden="true" />{t('proposals.process.working')}</p>
      : page.more && <button type="button" className="fw-button" data-review-more disabled={loading} onClick={() => void load(page.next)}>{t('proposals.process.showMore')}</button>}
  </div>
}

function Batches({ run, batches, phone, onOpenSession }: { run: ReviewRunDetail; batches: ProcessBatch[]; phone: boolean; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useI18n()
  const running = run.status === 'running'
  const last = batches.length - 1
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set([running ? last : 0]))
  // A batch that starts while the page is open joins the ones already shown.
  useEffect(() => { if (running) setOpen(current => current.has(last) ? current : new Set([...current, last])) }, [running, last])
  // A single batch has no heading. It stays the same section when a second one joins it, so what
  // is open, focused or scrolled to in it stays.
  const single = batches.length === 1
  return <>{batches.map((batch, index) => <section key={index} className="review-run-batch" data-review-batch={index}>
    {!single && <button type="button" className="review-run-batch-head" aria-expanded={open.has(index)} onClick={() => setOpen(current => {
      const next = new Set(current)
      if (!next.delete(index)) next.add(index)
      return next
    })}>
      <ChevronRight size={16} aria-hidden="true" /><h3>{t('proposals.process.batch', { number: index + 1, total: batches.length })}</h3>
      <span className="review-run-meta">{t('proposals.process.requests', { count: batch.requests, value: formatCount(batch.requests) })} · {formatCompactDuration(Math.max(0, batch.updatedAt - batch.startedAt))}</span>
    </button>}
    {(single || open.has(index)) && <BatchBody run={run} index={index} phone={phone} onOpenSession={onOpenSession} />}
  </section>)}</>
}

/** How one review or fact-promotion run went, read-only: its result, then each batch as a conversation. */
export default function ReviewRunView({ id, phone = false, headerBack, onBack, onOpenProposal, onOpenSession }: {
  id: string
  phone?: boolean
  /** The phone page's own header returns from here. */
  headerBack: boolean
  onBack: () => void
  onOpenProposal: (id: string) => void
  onOpenSession?: (sessionId: string) => void
}) {
  const { t } = useI18n()
  const read = useCallback((signal: AbortSignal) => proposalsApi.run(id, signal), [id])
  const { value: run, error, loading, reload } = useProposalRead<ReviewRunDetail>(read)
  const running = run?.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => { if (!document.hidden) reload() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [running, reload])
  const process = run?.process
  const outcome = run && !running ? reviewOutcomeDetail(run) ?? run.detail : null
  const facts: [string, ReactNode][] = run && process ? [
    [t('proposals.process.model'), process.models?.join(', ')],
    [t('proposals.process.started'), formatDateTime(run.startedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })],
    [t('proposals.process.duration'), formatCompactDuration(Math.max(0, (run.finishedAt ?? Date.now()) - run.startedAt))],
    [t('proposals.process.requestCount'), process.requests ? formatCount(process.requests) : null],
    [t('proposals.process.cost'), typeof process.cost === 'number' ? formatUsdCost(process.cost) : null],
  ] : []

  return <div data-review-run={id} data-review-run-status={run?.status} aria-busy={loading} className="review-run">
    {!headerBack && <button type="button" className="proposals-link review-run-back" data-review-run-back onClick={onBack}><ArrowLeft size={14} aria-hidden="true" />{t('proposals.process.back')}</button>}
    {!run ? error ? <p role="alert" className="tasks-error">{error}</p> : <p role="status" className="text-fw-text-muted">{t('common.loading')}</p> : <>
      <header className="review-run-head">
        <div className="flex flex-wrap items-center gap-2">
          <h2>{runKindLabel(run.kind)}</h2><ProposalChip tone={run.status}>{runStatusLabel(run.status)}</ProposalChip>
          <span className="review-run-meta">{run.kind === 'review' && run.sessionId ? onOpenSession ? <button type="button" className="proposals-link" onClick={() => onOpenSession(run.sessionId!)}>{run.sessionId}</button> : run.sessionId : run.agent}</span>
        </div>
        <dl>{facts.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {outcome && <p className="[overflow-wrap:anywhere]" data-review-run-outcome>{outcome}</p>}
        {run.produced.length > 0 && <div className="proposals-list" data-review-run-produced>{run.produced.map(proposal => <button key={proposal.id} type="button" className="proposals-row" data-review-run-proposal={proposal.id} onClick={() => onOpenProposal(proposal.id)}>
          <span className="proposals-row-main"><span className="proposals-row-title block"><ProposalTitle proposal={proposal} /></span><span className="proposals-row-rule"><ProposalText text={proposal.rule} /></span></span>
          <span className="flex shrink-0 gap-1.5"><ProposalChip tone={proposal.status}>{proposalStatusLabel(proposal.status)}</ProposalChip></span>
        </button>)}</div>}
      </header>
      {process?.state === 'recorded' ? <Batches run={run} batches={process.batches ?? []} phone={phone} onOpenSession={onOpenSession} />
        : running ? <p role="status" className="flex items-center gap-2 text-fw-small text-fw-text-muted"><LoaderCircle size={14} className="animate-spin" aria-hidden="true" />{t('proposals.process.working')}</p>
        : <div data-review-run-empty={process?.state}><EmptyState variant="detail" title={process?.state === 'not-kept' ? t('proposals.process.notKept') : t('proposals.process.none')} /></div>}
    </>}
  </div>
}
