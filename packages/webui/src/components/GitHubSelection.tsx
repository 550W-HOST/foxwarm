import { useEffect, useId, useState } from 'react'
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
    setError(undefined)
    setRepositories(undefined)
    onChange({ installationId: next, repositoryIds: [] })
  }
  const refresh = async () => {
    setChecking(true)
    choose('')
    try { setChoices(await connectionsRequest<GitHubChoices>('installations', { candidate }, 'github')) }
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
  return <>
    <div className="space-y-2 text-fw-control text-fw-text-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="break-all">{t('connections.github.login', { login: choices.login })}</span>
        <button type="button" className="fw-button fw-button-ghost fw-button-compact foxwarm-touch-target" disabled={busy} onClick={onSwitch}>{t('connections.github.switch')}</button>
      </div>
      {!options.length && <p>{t('connections.github.first')}</p>}
      <div className="flex flex-wrap gap-2">
        <a href={choices.installUrl} target="_blank" rel="noopener noreferrer" className="fw-button foxwarm-touch-target"><ExternalLink size={15} />{t('connections.github.install')}</a>
        <button type="button" className="fw-button foxwarm-touch-target" data-github-recheck disabled={busy} onClick={() => void refresh()}><RefreshCw className={checking ? 'animate-spin' : ''} size={15} />{t('connections.github.recheck')}</button>
      </div>
      <p className="text-fw-small">{t('connections.github.pending')}</p>
    </div>
    {options.length > 0 && <div>
      <label className="mb-1 block text-fw-control font-medium text-fw-text-strong" htmlFor={id}>{t('connections.github.owner')}</label>
      <Select id={id} data-github-owner className="fw-field foxwarm-touch-target w-full" value={installationId} options={options} disabled={busy} onChange={choose} placeholder={t('connections.github.chooseOwner')} />
    </div>}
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
