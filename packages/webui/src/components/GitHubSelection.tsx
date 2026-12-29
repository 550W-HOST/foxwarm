import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { ConnectionError, connectionErrorKey, connectionsRequest, type GitHubChoices, type GitHubRepository } from '../cloudConnections'
import type { PlainMessageKey } from '../i18n/core'
import { useI18n } from '../i18n/react'
import MultiSelect from './MultiSelect'
import Select from './Select'

export interface RepositorySelection { installationId: string; repositoryIds: string[] }

export default function GitHubSelection({ grant, value, onChange, onEnd, onSwitch, disabled }: {
  grant: GitHubChoices & { candidate: string }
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
  const [checking, setChecking] = useState(false)
  const [repositories, setRepositories] = useState<GitHubRepository[]>()
  const [error, setError] = useState<PlainMessageKey>()
  const { candidate } = grant
  const { installationId, repositoryIds } = value
  const busy = checking || disabled
  const failed = (failure: unknown) => {
    const key = connectionErrorKey(failure)
    if (failure instanceof ConnectionError && ['invalid_candidate', 'github_sso_required', 'reconnect_required'].includes(failure.code ?? '')) onEnd(key)
    else setError(key)
  }
  const choose = (next: string) => {
    setPending(false)
    setError(undefined)
    setRepositories(undefined)
    onChange({ installationId: next, repositoryIds: [] })
  }
  const refresh = async () => {
    setChecking(true)
    choose('')
    try {
      const next = await connectionsRequest<GitHubChoices>('installations', { candidate }, 'github')
      const previous = new Set(choices.installations.map(item => item.id))
      setPending(next.installations.every(item => previous.has(item.id)))
      setChoices(next)
    }
    catch (failure) { failed(failure) }
    finally { setChecking(false) }
  }
  useEffect(() => {
    if (!installationId) return
    let current = true
    connectionsRequest<{ repositories: GitHubRepository[] }>('repositories', { candidate, installationId }, 'github')
      .then(result => { if (current) setRepositories(result.repositories) }, failure => { if (current) failed(failure) })
    return () => { current = false }
  }, [candidate, installationId])
  const options = choices.installations.map(item => ({ value: item.id, label: item.login,
    detail: t(item.type === 'Organization' ? 'connections.github.organization' : 'connections.github.personal') }))
  const first = !options.length
  const install = useRef<HTMLAnchorElement>(null)
  useLayoutEffect(() => {
    if (first) install.current?.focus()
  }, [first])
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 text-fw-control text-fw-text-muted">
      <span className="break-all">{t('connections.github.login', { login: choices.login })}</span>
      <button type="button" className="fw-button fw-button-ghost fw-button-compact foxwarm-touch-target" disabled={busy} onClick={onSwitch}>{t('connections.github.switch')}</button>
    </div>
    <div className="space-y-2 text-fw-control text-fw-text-muted">
      {first ? <p>{t('connections.github.first')}</p> : <div>
        <label className="mb-1 block font-medium text-fw-text-strong" htmlFor={id}>{t('connections.github.owner')}</label>
        <Select id={id} data-github-owner className="fw-field foxwarm-touch-target w-full" value={installationId} options={options} disabled={busy} onChange={choose} placeholder={t('connections.github.chooseOwner')} />
      </div>}
      <div className={first ? 'flex flex-wrap gap-2' : 'flex flex-wrap items-center gap-x-1 text-fw-small'}>
        {!first && <span>{t('connections.github.missingOrg')}</span>}
        <a href={choices.installUrl} target="_blank" rel="noopener noreferrer" ref={install} data-autofocus={first || undefined}
          className={first ? 'fw-button fw-button-primary foxwarm-touch-target' : 'text-fw-accent hover:underline'}>
          {first && <ExternalLink size={15} />}{t('connections.github.install')}
        </a>
        {!first && <span aria-hidden="true">·</span>}
        <button type="button" className={first ? 'fw-button foxwarm-touch-target' : 'text-fw-accent hover:underline disabled:opacity-50'} data-github-recheck disabled={busy} onClick={() => void refresh()}>
          {first && <RefreshCw className={checking ? 'animate-spin' : ''} size={15} />}{t('connections.github.recheck')}
        </button>
      </div>
      {pending && <p role="status" className="text-fw-small">{t('connections.github.pending')}</p>}
    </div>
    {error && <p role="alert" className="text-fw-control text-fw-danger">{t(error)}</p>}
    {installationId && !error && (!repositories?.length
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
