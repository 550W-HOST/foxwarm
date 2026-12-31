import { useId, type CSSProperties, type KeyboardEvent, type SyntheticEvent } from 'react'
import { useI18n } from '../i18n/react'
import { isImeComposing } from '../sendKey'

const MAX_ROWS = 6
// React has no type for this property, which Chromium, Safari and Firefox (111 and later) support.
const maskStyle = { WebkitTextSecurity: 'disc' } as CSSProperties
const canMaskText = typeof CSS !== 'undefined' && CSS.supports('-webkit-text-security', 'disc')

const prevent = (event: SyntheticEvent) => event.preventDefault()

/**
 * The field for a secret's value: one row and masked like a password input, but it keeps the line
 * breaks of a pasted key. It then grows with the lines up to a limit and says how many there are.
 * The value lives only in the caller's memory. A browser that can't mask a textarea gets a plain
 * password input, which drops line breaks but never shows the value.
 */
export default function SecretInput({ value, onChange, submitOnEnter = false, className = '', ...field }: {
  value: string
  onChange: (value: string) => void
  /** Enter submits the surrounding form and Shift+Enter adds a line. Otherwise the caller handles Enter. */
  submitOnEnter?: boolean
  /** Classes of the wrapper around the field and its line count. */
  className?: string
  id?: string
  placeholder?: string
  disabled?: boolean
  autoFocus?: boolean
  'aria-label'?: string
  'data-autofocus'?: boolean
}) {
  const { t } = useI18n()
  const countId = useId()
  if (!canMaskText) return (
    <div className={`min-w-0 ${className}`}>
      <input {...field} type="password" data-secret-input value={value} onChange={event => onChange(event.target.value)}
        autoComplete="new-password" spellCheck={false} className="fw-field" />
    </div>
  )
  // The last line break of a copied key doesn't start a line of the value.
  const lines = value.replace(/\n+$/, '').split('\n').length
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!submitOnEnter || event.key !== 'Enter' || event.shiftKey || isImeComposing(event.nativeEvent)) return
    event.preventDefault()
    // Like Enter in an input: nothing happens while the submit button is disabled.
    event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
  }
  return (
    <div className={`min-w-0 ${className}`}>
      <textarea {...field} data-secret-input value={value} style={maskStyle}
        // Line breaks before the value are not part of it, and an empty field stays empty.
        onChange={event => onChange(event.target.value.replace(/^\n+/, ''))}
        onKeyDown={handleKeyDown}
        // As in a password input, the value can't be taken out of the field.
        onCopy={prevent} onCut={prevent} onDragStart={prevent}
        rows={Math.min(value.split('\n').length, MAX_ROWS)} wrap="off"
        enterKeyHint={submitOnEnter ? 'go' : undefined}
        autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
        aria-describedby={lines > 1 ? countId : undefined}
        className="fw-field" />
      <p id={countId} role="status" hidden={lines < 2} className="mt-1 text-fw-small text-fw-text-muted">{lines > 1 && t('secrets.lines', { count: lines })}</p>
    </div>
  )
}
