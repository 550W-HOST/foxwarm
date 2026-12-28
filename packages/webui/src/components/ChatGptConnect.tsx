import { useEffect, useState, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, Check, ExternalLink, Loader2 } from 'lucide-react'
import { CHATGPT_SERVICE, CHATGPT_USAGE_URL, type ChatGptAccount } from '../chatGptAccount'
import { useI18n } from '../i18n/react'
import { formatTokenCount } from '../setupModels'
import { BrandGlyph, ServiceMark } from './BrandMarks'
import Select from './Select'

/** OpenAI's sign-in button: black with the mark, inverted in dark mode, never the accent fill. */
export function ChatGptButton({ onClick, className = '' }: { onClick: () => void; className?: string }) {
  const { t } = useI18n()
  return (
    <button type="button" data-chatgpt-continue onClick={onClick}
      className={`fw-chatgpt-button inline-flex h-11 items-center justify-center gap-2.5 rounded-fw-control px-5 text-fw-ui font-medium ${className}`}>
      <BrandGlyph mark="openai" className="h-5 w-5" />{t('setup.chatgpt.continueWith')}
    </button>
  )
}

export function ManageUsageLink({ className }: { className: string }) {
  const { t } = useI18n()
  return (
    <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer" data-chatgpt-usage className={className}>
      {t('setup.chatgpt.manageUsage')}<ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </a>
  )
}

const linkClass = 'inline-flex items-center gap-1 font-medium text-fw-accent hover:underline'

/** The first choice when adding a provider. An account that is already signed in is shown and can be changed here. */
export function ChatGptOffer({ account, onContinue }: { account: ChatGptAccount; onContinue: () => void }) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const { status } = account
  const signedIn = status?.state === 'connected' || status?.state === 'no-plan'
  const signOut = async () => {
    setBusy(true); setFailure(null)
    try { await account.signOut() } catch (cause) { setFailure((cause as Error).message) } finally { setBusy(false) }
  }
  return (
    <section data-chatgpt-offer className="rounded-fw-md border border-fw-border bg-fw-surface p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('setup.chatgpt.offerTitle')}</h2>
          <p className="mt-1 text-fw-control text-fw-text">{t('setup.chatgpt.offerBody')}</p>
          <p className="mt-1 text-fw-small text-fw-text-muted">{t('setup.chatgpt.offerScope')}</p>
        </div>
        <ChatGptButton onClick={onContinue} className="w-full shrink-0 sm:w-auto" />
      </div>
      {signedIn && (
        <div data-chatgpt-signed-in className="mt-3 flex flex-wrap items-center gap-2 border-t border-fw-border pt-3 text-fw-control text-fw-text">
          <span className="min-w-0 flex-1 break-words">{t('setup.chatgpt.signedInAs', { email: status.email ?? 'ChatGPT' })}</span>
          <button type="button" data-chatgpt-another className="fw-button fw-button-compact" disabled={busy} onClick={() => void account.begin(true)}>
            {t('setup.chatgpt.otherAccount')}
          </button>
          <button type="button" data-chatgpt-sign-out className="fw-button fw-button-ghost fw-button-compact" disabled={busy} onClick={() => void signOut()}>
            {t('setup.chatgpt.signOutConfirm')}
          </button>
        </div>
      )}
      {failure && (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-fw-control text-fw-danger">
          <span className="min-w-0 flex-1">{failure}</span>
          <button type="button" className="fw-button fw-button-compact" disabled={busy} onClick={() => void signOut()}>{t('common.retry')}</button>
        </div>
      )}
    </section>
  )
}

export function ChatGptBar({ onBack, account }: { onBack?: () => void; account?: ChatGptAccount }) {
  const { t } = useI18n()
  return (
    <div className="flex items-center gap-3 rounded-fw-md border border-fw-border bg-fw-surface-sunken/50 px-3.5 py-2.5">
      {onBack && (
        <button type="button" data-add-back onClick={onBack} className="fw-button fw-button-compact">
          <ArrowLeft className="h-3.5 w-3.5" />{t('setup.models.add.back')}
        </button>
      )}
      <ServiceMark serviceId={CHATGPT_SERVICE} size="sm" />
      <div className="min-w-0 flex-1">
        <div className="text-fw-ui font-semibold text-fw-text-strong">ChatGPT</div>
        {account?.status?.email && <div className="truncate text-fw-small text-fw-text-muted">{account.status.email}</div>}
      </div>
      {account?.status?.state === 'connected' && (
        <span className="inline-flex items-center gap-1.5 text-fw-small text-fw-success">
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-fw-success" />{t('setup.models.statusConnected')}
        </span>
      )}
    </div>
  )
}

/** The running or failed sign-in. The caller shows it while `account.signingIn`. */
export function ChatGptSignInPanel({ account, onCancel, onUseKey }: { account: ChatGptAccount; onCancel: () => void; onUseKey?: () => void }) {
  const { t } = useI18n()
  const signIn = account.status?.signIn ?? null
  const link = signIn?.authorizationUrl
  // No sign-in left to wait for: Foxwarm restarted, or another page cancelled it.
  const failure = account.error ? 'request' : account.starting ? null : !signIn ? 'interrupted' : signIn.phase === 'failed' ? signIn.failure : null
  const [pasting, setPasting] = useState(false)
  const [address, setAddress] = useState('')
  const [wrong, setWrong] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const openAgain = (className: string) => link && (
    <a href={link} target="_blank" rel="noreferrer" data-chatgpt-open className={className}>
      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{t('setup.chatgpt.openAgain')}
    </a>
  )

  if (failure) {
    const email = account.status?.email ?? ''
    const [title, body] = failure === 'declined' ? [t('setup.chatgpt.declinedTitle'), t('setup.chatgpt.declinedBody')]
      : failure === 'no-plan' ? [t('setup.chatgpt.noPlanTitle'), t('setup.chatgpt.noPlanBody', { email })]
      : failure === 'other-account' ? [t('setup.chatgpt.otherTitle'), t('setup.chatgpt.otherBody', { email })]
      : failure === 'not-eligible' ? [t('setup.chatgpt.noPlanTitle'), t('setup.chatgpt.notEligibleBody')]
      : failure === 'sign-in-required' ? [t('setup.chatgpt.disconnected'), t('setup.chatgpt.disconnectedBody')]
      : failure === 'expired' ? [t('setup.chatgpt.declinedTitle'), t('setup.chatgpt.expiredBody')]
      : failure === 'interrupted' ? [t('setup.chatgpt.declinedTitle'), t('setup.chatgpt.interruptedBody')]
      : [t('setup.chatgpt.declinedTitle'), account.error?.message ?? t('setup.chatgpt.failedBody')]
    const retry = () => { setPasting(false); setAddress(''); setWrong(null) }
    return (
      <section role="alert" data-chatgpt-failure={failure} className="rounded-fw-md border border-fw-warning-border bg-fw-warning-surface p-5">
        <h2 className="flex items-center gap-2 text-fw-ui font-semibold text-fw-text-strong">
          <AlertTriangle className="h-4 w-4 shrink-0 text-fw-warning" aria-hidden="true" />{title}
        </h2>
        <p className="mt-1.5 break-words text-fw-control text-fw-text">{body}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" data-chatgpt-retry className="fw-button fw-button-primary" onClick={() => { retry(); void account.begin() }}>
            {t('setup.chatgpt.tryAgain')}
          </button>
          {(failure === 'other-account' || failure === 'not-eligible') && (
            <button type="button" data-chatgpt-another className="fw-button" onClick={() => { retry(); void account.begin(true) }}>
              {t('setup.chatgpt.otherAccount')}
            </button>
          )}
          {onUseKey
            ? <button type="button" className="fw-button" onClick={onUseKey}>{t('setup.chatgpt.useKey')}</button>
            : <button type="button" className="fw-button fw-button-ghost" onClick={onCancel}>{t('setup.models.sheet.cancel')}</button>}
        </div>
      </section>
    )
  }

  if (signIn?.paste || pasting) {
    const submit = async () => {
      setBusy(true); setWrong(null)
      try {
        if (!await account.complete(address)) setWrong(t('setup.chatgpt.pasteWrong'))
      } catch (cause) {
        setWrong((cause as Error).message)
      } finally { setBusy(false) }
    }
    return (
      <form data-chatgpt-paste className="rounded-fw-md border border-fw-border bg-fw-surface p-5" onSubmit={event => { event.preventDefault(); void submit() }}>
        <h2 className="text-fw-title font-semibold text-fw-text-strong">{t('setup.chatgpt.pasteTitle')}</h2>
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-fw-ui text-fw-text marker:text-fw-text-muted">
          <li>{t('setup.chatgpt.paste1')} {openAgain(linkClass)}</li>
          <li>{t('setup.chatgpt.paste2')}</li>
          <li>{t('setup.chatgpt.paste3')}</li>
        </ol>
        <label className="mt-5 block text-fw-control font-medium text-fw-text-strong">{t('setup.chatgpt.pasteLabel')}
          <input data-chatgpt-address value={address} onChange={event => { setAddress(event.target.value); setWrong(null) }}
            aria-invalid={wrong ? true : undefined} spellCheck={false} autoComplete="off" placeholder="http://127.0.0.1:18455/auth/callback?code=…"
            className="fw-field mt-1.5 w-full px-3 font-mono text-fw-control text-fw-text-strong" />
        </label>
        {wrong && <p role="alert" className="mt-2 text-fw-control text-fw-danger">{wrong}</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" className="fw-button" onClick={onCancel}>{t('setup.models.sheet.cancel')}</button>
          <button type="submit" className="fw-button fw-button-primary" disabled={busy || !address.trim()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{t('setup.chatgpt.continue')}
          </button>
        </div>
      </form>
    )
  }

  return (
    <div data-chatgpt-waiting className="space-y-4">
      <section className="rounded-fw-md border border-fw-border bg-fw-surface p-5">
        <h2 className="text-fw-title font-semibold text-fw-text-strong">{t('setup.chatgpt.waitTitle')}</h2>
        <p className="mt-1 text-fw-ui text-fw-text">{t('setup.chatgpt.waitBody')}</p>
        <p role="status" className="mt-4 flex items-center gap-2 text-fw-control text-fw-text-muted">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />{t('setup.chatgpt.waiting')}
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          {openAgain('fw-button')}
          <button type="button" data-chatgpt-cancel className="fw-button fw-button-ghost" onClick={onCancel}>{t('setup.models.sheet.cancel')}</button>
        </div>
      </section>
      {link && (
        <button type="button" data-chatgpt-paste-instead className={`${linkClass} text-fw-control`} onClick={() => setPasting(true)}>
          {t('setup.chatgpt.pasteInstead')}
        </button>
      )}
    </div>
  )
}

/** Choosing the account's models: all of them for a new provider, or more for the existing one. */
export function ChatGptModels({ account, existing, firstRun, busy, footerClassName, onAdd, onClose, onBack }: {
  account: ChatGptAccount
  /** Model IDs the provider already has; null for a new provider. */
  existing: ReadonlySet<string> | null
  firstRun: boolean
  busy: boolean
  footerClassName: string
  onAdd: (models: string[], defaultModel: string) => void
  onClose?: () => void
  onBack?: () => void
}) {
  const { t } = useI18n()
  const { status, markModelsSeen } = account
  const models = status?.models ?? []
  const [choice, setChoice] = useState<string[] | null>(null)
  const [preferred, setPreferred] = useState<string | null>(null)
  const listed = models.length > 0
  useEffect(() => { if (listed) markModelsSeen() }, [listed, markModelsSeen])
  const selected = models.map(model => model.id).filter(id => choice ? choice.includes(id) : !existing)
  const defaultModel = preferred && selected.includes(preferred) ? preferred : selected[0] ?? ''
  const toggle = (id: string) => setChoice(selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id])
  let list: ReactNode
  const error = account.error ?? { message: t('setup.chatgpt.modelsFailed') }
  if (!listed)
    list = (status || account.error) && !account.listing
      ? <div role="alert" className="flex flex-wrap items-center gap-3 rounded-fw-md border border-fw-warning-border bg-fw-warning-surface px-3 py-2.5 text-fw-control text-fw-text">
          <span className="min-w-0 flex-1">{error.message}</span>
          {(error.code === 'not-eligible' || error.code === 'sign-in-required') && (
            <button type="button" data-chatgpt-another className="fw-button fw-button-compact" onClick={() => void account.begin(true)}>{t('setup.chatgpt.otherAccount')}</button>
          )}
          <button type="button" data-chatgpt-list-retry className="fw-button fw-button-compact"
            onClick={() => void (error.code === 'sign-in-required' ? account.begin() : account.refreshModels())}>
            {error.code === 'sign-in-required' ? t('setup.chatgpt.signInTitle') : t('common.retry')}
          </button>
        </div>
      : <p role="status" className="flex items-center gap-2 text-fw-control text-fw-text-muted"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{t('setup.models.add.listingModels')}</p>
  else
    list = (
      <div className="max-h-64 divide-y divide-fw-border overflow-y-auto rounded-fw-md border border-fw-border bg-fw-surface">
        {models.map(model => {
          const added = existing?.has(model.id) === true
          return (
            <label key={model.id} data-add-model-row={model.id} className={`flex cursor-pointer items-start gap-3 px-3.5 py-2.5 text-fw-ui hover:bg-fw-hover ${added ? 'opacity-50' : ''}`}>
              <input type="checkbox" className="mt-1" checked={added || selected.includes(model.id)} disabled={added} onChange={() => toggle(model.id)} />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-fw-text-strong">{model.name}</span>
                <span className="mt-0.5 block text-fw-small text-fw-text-muted">
                  <span className="font-mono">{model.id}</span>
                  {model.contextLimit ? ` · ${t('setup.models.add.ctxFact', { value: formatTokenCount(model.contextLimit) })}` : ''}
                </span>
              </span>
            </label>
          )
        })}
      </div>
    )
  return (
    <>
      <div data-chatgpt-models className={onClose ? 'min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4' : 'space-y-4'}>
        {!existing && status?.state === 'connected' && account.error?.code !== 'not-eligible' && (
          <section className="rounded-fw-md border border-fw-success-border bg-fw-success-surface px-4 py-3">
            <h2 className="flex items-center gap-2 text-fw-ui font-semibold text-fw-text-strong">
              <Check className="h-4 w-4 shrink-0 text-fw-success" aria-hidden="true" />{t('setup.chatgpt.connectedTitle')}
            </h2>
            <p className="mt-1 text-fw-control text-fw-text">{t(firstRun ? 'setup.chatgpt.connectedContinue' : 'setup.chatgpt.connectedAdd')}</p>
            <p className="mt-1 text-fw-control text-fw-text">{t('setup.chatgpt.connectedBody')} <ManageUsageLink className={linkClass} /></p>
          </section>
        )}
        <ChatGptBar account={account} onBack={onBack} />
        {!existing && selected.length > 1 && (
          <label className="block text-fw-control font-medium text-fw-text-strong">{t('setup.models.add.defaultModel')}
            <Select data-add-default-model value={defaultModel} onChange={setPreferred} className="fw-field mt-1.5 w-full px-3"
              options={models.filter(model => selected.includes(model.id)).map(model => ({ value: model.id, label: model.name }))} />
          </label>
        )}
        <div>
          <div className="mb-1.5 text-fw-control font-medium text-fw-text-strong">{t('setup.chatgpt.models')}</div>
          {list}
        </div>
      </div>
      <div className={footerClassName}>
        <span className="flex-1 text-fw-small text-fw-text-muted">{t('setup.models.add.addsCount', { count: selected.length })}</span>
        {onClose && <button type="button" className="fw-button" onClick={onClose}>{t('setup.models.sheet.cancel')}</button>}
        <button type="button" data-add-confirm className="fw-button fw-button-primary" disabled={busy || selected.length === 0} onClick={() => onAdd(selected, defaultModel)}>
          {busy ? t('setup.models.saving') : firstRun ? t('setup.models.saveAndContinue') : t('setup.models.add.addButton')}
        </button>
      </div>
    </>
  )
}
