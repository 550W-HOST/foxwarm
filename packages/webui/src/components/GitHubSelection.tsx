import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { ConnectionError, connectionErrorKey, connectionsRequest, type CloudConnection, type GitHubChoices, type GitHubRepository } from '../cloudConnections'
import type { PlainMessageKey } from '../i18n/core'
import { useI18n } from '../i18n/react'
import MultiSelect from './MultiSelect'
import Select from './Select'

export interface RepositorySelection { installationId: string; repositoryIds: string[] }

export default function GitHubSelection({ grant, previous, value, onChange, onBusy, onEnd, onSwitch, disabled }: {
  grant: GitHubChoices & { candidate: string }
  previous?: Extract<CloudConnection, { provider: 'github' }>
  onBusy: (busy: boolean) => void
  value: RepositorySelection
  onChange: (selection: RepositorySelection) => void
  onEnd: (message: PlainMessageKey) => void
  onSwitch: () => void
  disabled: boolean
}) {
  const { t } = useI18n()
  const id = useId()
  const [choices, setChoices] = useState<GitHubChoices>(grant)
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState<'installations' | 'repositories'>()
  const [repositories, setRepositories] = useState<GitHubRepository[]>()
  const [removed, setRemoved] = useState<string[]>([])
  const [error, setError] = useState<{ key: PlainMessageKey; retry: boolean }>()
  const { candidate } = grant
  const { installationId, repositoryIds } = value
  const busy = !!loading || disabled
  const owner = useRef<HTMLElement>(null)
  const install = useRef<HTMLAnchorElement>(null)
  const check = useRef<HTMLButtonElement>(null)
  const focus = useRef<'owner' | 'check'>('owner')
  const previousOwner = previous?.installation.accountId
  const original = choices.installations.find(item => item.accountId === previousOwner)?.id
  const options = choices.installations.map(item => ({ value: item.id, label: item.login,
    detail: t(item.type === 'Organization' ? 'connections.github.organization' : 'connections.github.personal') }))
  const first = !options.length
  const checking = loading === 'installations'
  useLayoutEffect(() => {
    if (!loading) (focus.current === 'check' ? check.current : owner.current ?? install.current)?.focus()
  }, [loading])

  const load = async (next: string, recheck = false, selected = repositories?.filter(repo => repositoryIds.includes(repo.id))) => {
    let retry = !recheck
    setLoading(recheck ? 'installations' : 'repositories')
    onBusy(true)
    setError(undefined)
    setPending(false)
    focus.current = 'owner'
    try {
      if (recheck) {
        const updated = await connectionsRequest<GitHubChoices>('installations', { candidate }, 'github')
        const before = new Set(choices.installations.map(item => item.id))
        const unchanged = updated.installations.every(item => before.has(item.id))
        setPending(unchanged)
        if (unchanged) focus.current = 'check'
        setChoices(updated)
        const account = choices.installations.find(item => item.id === next)?.accountId ?? previousOwner
        next = updated.installations.find(item => item.accountId === account)?.id ?? ''
        if (next && !installationId) selected = previous?.repositories
        if (next && next !== installationId) onChange({ installationId: next, repositoryIds })
        retry = true
      }
      selected ??= next === original ? previous?.repositories ?? [] : []
      const available = next ? (await connectionsRequest<{ repositories: GitHubRepository[] }>('repositories', { candidate, installationId: next }, 'github')).repositories : []
      const ids = new Set(available.map(repo => repo.id))
      setRepositories(available)
      setRemoved(selected.filter(repo => !ids.has(repo.id)).map(repo => repo.fullName))
      onChange({ installationId: next, repositoryIds: selected.filter(repo => ids.has(repo.id)).map(repo => repo.id) })
    } catch (failure) {
      focus.current = 'check'
      const key = connectionErrorKey(failure)
      if (failure instanceof ConnectionError && ['invalid_candidate', 'github_sso_required', 'reconnect_required'].includes(failure.code ?? '')) onEnd(key)
      else setError({ key, retry })
    } finally {
      setLoading(undefined)
      onBusy(false)
    }
  }
  const restored = useRef(false)
  useEffect(() => {
    if (!previous || restored.current) return
    restored.current = true
    if (original) {
      onChange({ installationId: original, repositoryIds: [] })
      void load(original)
    } else setRemoved(previous.repositories.map(repo => repo.fullName))
  }, [])
  const choose = (next: string) => {
    if (next === installationId) return
    setRepositories(undefined)
    setRemoved([])
    onChange({ installationId: next, repositoryIds: [] })
    void load(next, false, [])
  }
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 text-fw-control text-fw-text-muted">
      <span className="break-all">{t('connections.github.login', { login: choices.login })}</span>
      <button type="button" className="fw-button fw-button-ghost fw-button-compact foxwarm-touch-target" disabled={busy} onClick={onSwitch}>{t('connections.github.switch')}</button>
    </div>
    <div className="space-y-2 text-fw-control text-fw-text-muted">
      {first ? <p>{t('connections.github.first')}</p> : <div>
        <label className="mb-1 block font-medium text-fw-text-strong" htmlFor={id}>{t('connections.github.owner')}</label>
        <Select ref={owner} id={id} data-github-owner data-autofocus className="fw-field foxwarm-touch-target w-full" value={installationId} options={options} disabled={busy} onChange={choose} placeholder={t('connections.github.chooseOwner')} />
      </div>}
      <div className={first ? 'flex flex-wrap gap-2' : 'flex flex-wrap items-center gap-x-1 text-fw-small'}>
        {!first && <span>{t('connections.github.missingOrg')}</span>}
        <a href={choices.installUrl} target="_blank" rel="noopener noreferrer" ref={install} data-autofocus={first || undefined}
          className={first ? 'fw-button fw-button-primary foxwarm-touch-target' : 'text-fw-accent hover:underline'}>
          {first && <ExternalLink size={15} />}{t('connections.github.install')}
        </a>
        {!first && <span aria-hidden="true">·</span>}
        <button type="button" className={first ? 'fw-button foxwarm-touch-target' : 'text-fw-accent hover:underline disabled:opacity-50'} ref={check} data-github-recheck disabled={busy} onClick={() => void load(installationId, true)}>
          {first && <RefreshCw className={checking ? 'animate-spin' : ''} size={15} />}{t('connections.github.recheck')}
        </button>
      </div>
      {pending && <p role="status" className="text-fw-small">{t('connections.github.pending')}</p>}
    </div>
    {error && <p role="alert" className="text-fw-control text-fw-danger">{t(error.key)}
      {error.retry && <button type="button" data-retry-repos className="ml-2 text-fw-accent hover:underline" disabled={busy} onClick={() => void load(installationId)}>{t('common.retry')}</button>}
    </p>}
    {removed.length > 0 && <p data-removed-repos role="status" className="break-words text-fw-control text-fw-warning">{t('connections.github.removed', { names: removed.join(t('connections.listSeparator')) })}</p>}
    {installationId && (repositories || !error) && (!repositories?.length
      ? <p role="status" className="text-fw-control text-fw-text-muted">{t(repositories ? 'connections.github.none' : 'connections.github.loading')}</p>
      : <div>
        <label htmlFor={`${id}-repos`} className="mb-1 block text-fw-control font-medium text-fw-text-strong">{t('connections.github.repositories')}</label>
        <MultiSelect id={`${id}-repos`} data-github-repositories aria-label={t('connections.github.repositories')} placeholder={t('connections.github.chooseRepos')}
          value={repositoryIds} disabled={busy} onChange={ids => onChange({ installationId, repositoryIds: ids })}
          options={repositories.map(repo => ({ value: repo.id, label: repo.fullName }))}
          chipLabel={key => ({ label: repositories.find(repo => repo.id === key)?.fullName ?? key })} />
      </div>)}
  </>
}
