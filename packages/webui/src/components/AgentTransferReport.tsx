// The report of an export or import: what the file contains, what stays behind and why, what to
// check afterwards, and (for an import preview) the conflicts. Names from the file are plain text.
import { useEffect, useState } from 'react'
import { describeError, formatBytes, transfersApi, type TransferDetail, type TransferJob } from '../agentTransfers'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'

const INVENTORY: ReadonlyArray<readonly [string, PlainMessageKey]> = [
  ['member', 'agentTransfers.report.sessions'],
  ['message', 'agentTransfers.report.messages'],
  ['task', 'agentTransfers.report.tasks'],
  ['timer', 'agentTransfers.report.timers'],
  ['file', 'agentTransfers.report.files'],
  ['media', 'agentTransfers.report.media'],
]

const DETAIL_LABELS: Record<string, PlainMessageKey> = {
  secret: 'agentTransfers.detail.secret',
  droppedIdentity: 'agentTransfers.detail.droppedIdentity',
  remap: 'agentTransfers.detail.remap',
  inherit: 'agentTransfers.detail.inherit',
  createdBy: 'agentTransfers.detail.createdBy',
  node: 'agentTransfers.detail.node',
  defaultNode: 'agentTransfers.detail.defaultNode',
  model: 'agentTransfers.detail.model',
  modelFallback: 'agentTransfers.detail.modelFallback',
  channel: 'agentTransfers.detail.channel',
  globalRules: 'agentTransfers.detail.globalRules',
  excludedFile: 'agentTransfers.detail.excludedFile',
  mixedTask: 'agentTransfers.detail.mixedTask',
  detachedParent: 'agentTransfers.detail.detachedParent',
  detachedTaskParent: 'agentTransfers.detail.detachedTaskParent',
  excludedTimer: 'agentTransfers.detail.excludedTimer',
  closedWait: 'agentTransfers.detail.closedWait',
  closedQuestions: 'agentTransfers.detail.closedQuestions',
  artifact: 'agentTransfers.detail.artifact',
  fileDelivery: 'agentTransfers.detail.fileDelivery',
}

/** Kinds the file leaves out, in display order; every other kind is something to check afterwards. */
const LEFT_OUT = ['secret', 'droppedIdentity', 'inherit', 'createdBy', 'defaultNode', 'globalRules', 'excludedFile', 'mixedTask', 'excludedTimer', 'artifact', 'fileDelivery']

const STORE_LABELS: Record<string, PlainMessageKey> = {
  secrets: 'agentTransfers.store.secrets',
  credentials: 'agentTransfers.store.credentials',
  configuration: 'agentTransfers.store.configuration',
  access: 'agentTransfers.store.access',
  bindings: 'agentTransfers.store.bindings',
  devices: 'agentTransfers.store.devices',
  workspaces: 'agentTransfers.store.workspaces',
  artifacts: 'agentTransfers.store.artifacts',
  execution: 'agentTransfers.store.execution',
  reviews: 'agentTransfers.store.reviews',
  accounting: 'agentTransfers.store.accounting',
  journal: 'agentTransfers.store.journal',
  diagnostics: 'agentTransfers.store.diagnostics',
  indexes: 'agentTransfers.store.indexes',
}

const CONFLICT_LABELS: Record<string, PlainMessageKey> = {
  name_required: 'agentTransfers.conflict.nameRequired',
  invalid_agent: 'agentTransfers.conflict.invalidAgent',
  agent_conflict: 'agentTransfers.conflict.agent',
  session_conflict: 'agentTransfers.conflict.session',
  task_conflict: 'agentTransfers.conflict.task',
  timer_conflict: 'agentTransfers.conflict.timer',
  reference_conflict: 'agentTransfers.conflict.reference',
  policy_conflict: 'agentTransfers.conflict.policy',
  quota_exceeded: 'agentTransfers.conflict.quota',
}

/** Names shown per kind before "and N more". */
const PREVIEW_NAMES = 12

export const headingClass = 'text-sm font-semibold text-fw-text-strong'

/** The names of the secrets the file leaves out, from the report's preview. */
export const omittedSecrets = (job: TransferJob) => (job.report?.details || []).filter(detail => detail.kind === 'secret').map(detail => detail.name)

/** The plan's conflicts, shown with Import as because the name decides most of them. */
export function TransferConflicts({ job }: { job: TransferJob }) {
  const { t } = useI18n()
  const report = job.report
  if (!report?.conflicts.length) return null
  return <section data-transfer-conflicts className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2.5">
    <h4 className="text-sm font-semibold text-fw-danger">{t('agentTransfers.report.conflicts')}</h4>
    <p className="mt-0.5 text-xs text-fw-danger">{t('agentTransfers.report.conflictsHint')}</p>
    <ul className="mt-2 flex flex-col gap-1.5 text-sm text-fw-text-strong">
      {report.conflicts.map((conflict, index) => <li key={`${conflict.code}:${conflict.name ?? ''}:${index}`} data-transfer-conflict={conflict.code} className="flex flex-wrap items-baseline gap-x-2">
        <span>{CONFLICT_LABELS[conflict.code] ? t(CONFLICT_LABELS[conflict.code]) : conflict.error}</span>
        {conflict.name && <span className="break-all font-mono text-xs text-fw-text">{conflict.name}</span>}
      </li>)}
    </ul>
    {report.conflictCount > report.conflicts.length && <p className="mt-2 text-xs text-fw-danger">{t('agentTransfers.report.conflictsMore', { count: report.conflictCount - report.conflicts.length })}</p>}
  </section>
}

/** Whether a rename follows Import as: `<source>/x → <name>/x` (a `main` Session without a prefix keeps its ID as `x`). */
const followsImportAs = (item: TransferDetail, source: string, name: string) => {
  const rest = item.name.startsWith(`${source}/`) ? item.name.slice(source.length + 1) : item.name
  return item.targetSessionId === `${name}/${rest}`
}

type GroupProps = {
  kind: string
  items: TransferDetail[]
  total: number
  hint?: string
  /** Starts with no names shown, when the summary line above already says what they are. */
  summarized: boolean
  expanded: boolean
  loading: boolean
  onToggle: () => void
}

function DetailGroup({ kind, items, total, hint, summarized, expanded, loading, onToggle }: GroupProps) {
  const { t } = useI18n()
  const label = DETAIL_LABELS[kind] ? t(DETAIL_LABELS[kind]) : kind
  const shown = expanded ? items : summarized ? [] : items.slice(0, PREVIEW_NAMES)
  const remaining = Math.max(0, total - shown.length)
  // One expander per list, labelled with that list's own count; Show less once it is open.
  const toggle = expanded
    ? total > PREVIEW_NAMES || summarized ? t('agentTransfers.report.showLess') : null
    : remaining > 0 ? shown.length === 0 ? t('agentTransfers.report.showAll', { count: formatCount(total) }) : t('agentTransfers.report.showMore', { count: formatCount(remaining) }) : null
  return <div data-transfer-detail-kind={kind} className="py-2 first:pt-0 last:pb-0">
    <div className="flex items-baseline gap-2 text-sm">
      <span className="font-medium text-fw-text-strong">{label}</span>
      <span className="text-xs tabular-nums text-fw-text-muted">{formatCount(total)}</span>
    </div>
    {hint && <p className="mt-0.5 text-xs text-fw-text-muted">{hint}</p>}
    {shown.length > 0 && <ul className="mt-1 flex flex-wrap gap-1.5">
      {shown.map((item, index) => <li key={`${item.name}:${index}`} className="max-w-full break-all rounded bg-fw-neutral-surface px-1.5 py-0.5 font-mono text-xs text-fw-text-strong">
        {item.targetSessionId ? t('agentTransfers.detail.renamed', { name: item.name, target: item.targetSessionId }) : item.name}
      </li>)}
    </ul>}
    {toggle && <button type="button" data-transfer-detail-toggle={kind} aria-expanded={expanded} disabled={loading} onClick={onToggle}
      className="mt-1 text-xs font-medium text-fw-accent hover:underline disabled:opacity-60">
      {loading ? t('agentTransfers.report.loadingAll') : toggle}
    </button>}
  </div>
}

export default function AgentTransferReport({ job }: { job: TransferJob }) {
  const { t } = useI18n()
  const report = job.report
  // The report previews up to 100 details; opening a list that has more pages in the rest once.
  const [allDetails, setAllDetails] = useState<TransferDetail[] | null>(null)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [loadingKind, setLoadingKind] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => { setAllDetails(null); setExpanded(new Set()); setLoadError(null) }, [job.id, job.planRevision, job.attempt])
  if (!report) return null

  const toggle = async (kind: string, loaded: number, total: number) => {
    if (expanded.has(kind)) { setExpanded(current => new Set([...current].filter(entry => entry !== kind))); return }
    if (!allDetails && loaded < total) {
      setLoadingKind(kind)
      setLoadError(null)
      try {
        const items: TransferDetail[] = []
        for (let offset: number | null = 0; offset !== null && items.length < 20_000;) {
          const page = await transfersApi.report(job.id, offset)
          items.push(...page.items)
          offset = page.nextOffset
        }
        setAllDetails(items)
      } catch (error) {
        setLoadError(describeError(error).message)
        return
      } finally {
        setLoadingKind(null)
      }
    }
    setExpanded(current => new Set([...current, kind]))
  }

  const details = allDetails ?? report.details
  const byKind = new Map<string, TransferDetail[]>()
  for (const detail of details) byKind.set(detail.kind, [...(byKind.get(detail.kind) || []), detail])
  const totalOf = (kind: string) => Math.max(report.totals?.[kind] ?? 0, byKind.get(kind)?.length ?? 0)
  const kinds = [...new Set([...Object.keys(report.totals || {}).filter(kind => totalOf(kind) > 0), ...byKind.keys()])]
  const leftOut = LEFT_OUT.filter(kind => kinds.includes(kind))
  const toCheck = kinds.filter(kind => !LEFT_OUT.includes(kind))
  const count = (kind: string) => report.inventory.filter(row => row.kind === kind).reduce((total, row) => total + row.count, 0)
  const timers = count('timer')
  const stores = report.excludedStores.map(store => STORE_LABELS[store] ? t(STORE_LABELS[store]) : store)
  // Renames that all follow Import as are summarized by the line beside Import as; only exceptions need reading.
  const importAs = report.importAs || job.importAs
  const summarized = (kind: string) => kind === 'remap' && report.renamed && !!importAs
    && (byKind.get(kind) || []).every(item => followsImportAs(item, report.sourceAgent, importAs))
  const group = (kind: string) => {
    const items = byKind.get(kind) || []
    const total = totalOf(kind)
    return <DetailGroup key={kind} kind={kind} items={items} total={total} summarized={summarized(kind)} expanded={expanded.has(kind)} loading={loadingKind === kind}
      onToggle={() => void toggle(kind, items.length, total)}
      hint={kind === 'secret' ? t(job.operation === 'import' ? 'agentTransfers.report.secretsImport' : 'agentTransfers.report.secretsExport') : undefined} />
  }

  return <div className="flex flex-col gap-4" data-transfer-report>
    <section>
      <h4 className={headingClass}>{t('agentTransfers.report.contents')}</h4>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
        {INVENTORY.map(([kind, label]) => <div key={kind} data-transfer-inventory={kind} className="min-w-0">
          <dt className="text-xs text-fw-text-muted">{t(label)}</dt>
          <dd className="text-sm font-medium tabular-nums text-fw-text-strong">{formatCount(count(kind))}</dd>
        </div>)}
      </dl>
      <p className="mt-2 text-xs text-fw-text-muted">
        {[job.bytes ? t('agentTransfers.report.size', { size: formatBytes(job.bytes) }) : '', job.operation === 'import' && timers > 0 ? t('agentTransfers.report.timersPaused') : ''].filter(Boolean).join(' · ')}
      </p>
    </section>

    <section data-transfer-left-out>
      <h4 className={headingClass}>{t('agentTransfers.report.notIncluded')}</h4>
      {stores.length > 0 && <p className="mt-1 text-xs text-fw-text-muted">{t('agentTransfers.report.stores', { names: stores.join(t('agentTransfers.report.listSeparator')) })}</p>}
      {leftOut.length > 0 && <div className="mt-2 divide-y divide-fw-border-muted">{leftOut.map(group)}</div>}
    </section>

    {toCheck.length > 0 && <section data-transfer-to-check>
      <h4 className={headingClass}>{t('agentTransfers.report.changes')}</h4>
      <div className="mt-2 divide-y divide-fw-border-muted">{toCheck.map(group)}</div>
    </section>}

    {loadError && <p role="alert" className="text-xs text-fw-danger">{loadError}</p>}
  </div>
}
