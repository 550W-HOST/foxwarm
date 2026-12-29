import { useMemo, useState } from 'react'
import { ChevronDown, ExternalLink } from 'lucide-react'
import { accessControlDocsUrl, insertPolicyExample, policyExamples } from '../policyExamples'
import { useI18n } from '../i18n/react'
import ContextMenu from './ContextMenu'

/** "Insert example" and the documentation link of a rules editor. An example becomes part of the draft; nothing is saved. */
export default function PolicyExamples({ text, shape, nodeId, disabled = false, onInsert }: {
  text: string
  shape: 'policy' | 'layer'
  /** The Node the read-only example names. */
  nodeId?: string
  disabled?: boolean
  onInsert: (text: string, at: { line: number; column: number }) => void
}) {
  const { t, locale } = useI18n()
  const [trigger, setTrigger] = useState<HTMLElement | null>(null)
  const examples = policyExamples(nodeId)
  const usable = useMemo(() => insertPolicyExample(text, policyExamples()[0], shape) !== null, [text, shape])
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button type="button" data-policy-examples disabled={disabled || !usable} aria-haspopup="menu" aria-expanded={!!trigger} className="fw-button fw-button-compact"
        onClick={event => { const button = event.currentTarget; setTrigger(current => current ? null : button) }}>
        {t('toolAuthorization.examples.insert')}<ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      <a href={accessControlDocsUrl(locale)} target="_blank" rel="noopener noreferrer" data-policy-docs className="inline-flex items-center gap-1 text-fw-small text-fw-accent hover:underline">
        {t('toolAuthorization.examples.docs')}<ExternalLink aria-hidden="true" className="h-3 w-3" />
      </a>
      {!usable && <span className="min-w-0 text-fw-small text-fw-text-muted">{t('toolAuthorization.examples.unavailable')}</span>}
      <ContextMenu open={!!trigger} anchor={trigger} trigger={trigger} preferredPlacement="bottom-start" focusOnOpen title={t('toolAuthorization.examples.insert')}
        onClose={() => { setTrigger(null); trigger?.focus({ preventScroll: true }) }}
        entries={examples.map(example => ({ key: example.key, label: example.label, onSelect: () => {
          const next = insertPolicyExample(text, example, shape)
          if (next) onInsert(next.text, { line: next.line, column: 1 })
        } }))} />
    </div>
  )
}
