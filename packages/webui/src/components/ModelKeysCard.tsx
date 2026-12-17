import { useMemo, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/react'
import type { EffectiveModelLeaf, EffectivePreview, ModelsYamlOutline } from '../setupModels'
import { modelFieldClass, modelInlineFieldClass } from './modelUiHelpers'
import Select, { type SelectOption } from './Select'

// Bare one-model provider keys and values outside the current preview remain selectable.
function withCurrent(options: SelectOption[], value: string) {
  return value && !options.some((option) => option.value === value) ? [{ value, label: value }, ...options] : options
}

const VALID_ALIAS_NAME = /^[A-Za-z0-9._-]+$/

export interface ModelKeysCardProps {
  outline: Extract<ModelsYamlOutline, { ok: true }>
  platformKeys: readonly string[]
  effective: EffectivePreview | null
  onChangeDefaultModel: (modelKey: string) => void
  onChangeAdvisorModel: (modelKey: string | null) => void
  onSetAlias: (aliasKey: string, targetKey: string) => void
  onRemoveAlias: (aliasKey: string) => void
}

/**
 * Management › Models: the tenant's default model, advisor and aliases. They live in the tenant's
 * own models file and can point at its own or at platform models, so both Models views show this
 * card. Hidden while there is no model to choose.
 */
export default function ModelKeysCard({ outline, platformKeys, effective, onChangeDefaultModel, onChangeAdvisorModel, onSetAlias, onRemoveAlias }: ModelKeysCardProps) {
  const { t } = useI18n()
  const [addingAlias, setAddingAlias] = useState(false)
  const [newAliasName, setNewAliasName] = useState('')
  const [newAliasTarget, setNewAliasTarget] = useState('')
  const [aliasError, setAliasError] = useState<string | null>(null)

  const leavesByProvider = useMemo(() => {
    const map = new Map<string, EffectiveModelLeaf[]>()
    for (const leaf of effective?.models ?? []) {
      const list = map.get(leaf.providerKey) ?? []
      list.push(leaf)
      map.set(leaf.providerKey, list)
    }
    return map
  }, [effective])

  // Read-only platform models are valid destinations, never editable provider rows.
  const concreteOptions = useMemo(() => {
    const own = outline.providerOrder.flatMap((key) => {
      const leaves = leavesByProvider.get(key)
      if (leaves?.length) {
        return leaves.map((leaf) => ({
          value: leaf.key,
          label: leaf.displayName && leaf.displayName !== leaf.modelId
            ? `${leaf.key} · ${leaf.displayName}` : leaf.key,
        }))
      }
      return outline.providers[key].modelIds.map((id) => ({ value: `${key}/${id}`, label: `${key}/${id}` }))
    })
    return own.concat(platformKeys.map(key => ({ value: key, label: key })))
  }, [leavesByProvider, outline, platformKeys])

  // Only the default picker accepts aliases and virtual routes. With platform models, an unset
  // default leaves the choice to the platform.
  const defaultOptions = useMemo(() => {
    const options = platformKeys.length > 0 ? [{ value: '', label: t('platformModels.defaultModel') }, ...concreteOptions] : [...concreteOptions]
    if (outline.advisorTarget) options.push({ value: 'advisor', label: `advisor → ${outline.advisorTarget}` })
    for (const alias of outline.aliases) {
      options.push({ value: alias.key, label: `${alias.key} → ${alias.target}` })
    }
    for (const route of outline.otherEntries) {
      if (route.kind !== 'virtual') continue
      const kind = route.virtualType === 'session-hash' ? t('setup.models.sessionHashRoute') : t('setup.models.failoverRoute')
      options.push({ value: route.key, label: `${route.key} (${kind})` })
    }
    return withCurrent(options, outline.defaultModel)
  }, [concreteOptions, outline, platformKeys.length, t])

  if (concreteOptions.length === 0) return null
  const firstOptionValue = concreteOptions[0].value

  const handleAddAliasSubmit = () => {
    const name = newAliasName.trim()
    if (!name || !VALID_ALIAS_NAME.test(name)) {
      setAliasError(t('setup.models.aliasInvalid'))
      return
    }
    const usedNames = new Set([...outline.allEntryKeys, ...platformKeys.map(key => key.split('/')[0]), 'advisor'])
    if (usedNames.has(name)) {
      setAliasError(t('setup.models.aliasDuplicate'))
      return
    }
    const target = newAliasTarget || firstOptionValue
    onSetAlias(name, target)
    setNewAliasName('')
    setNewAliasTarget('')
    setAliasError(null)
    setAddingAlias(false)
  }

  return (
    <div data-model-keys className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
      <div className="border-b border-fw-border px-4 py-3">
        <h3 className="text-sm font-semibold text-fw-text-strong">{t('setup.models.keysTitle')}</h3>
      </div>
      <div className="space-y-4 p-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="text-xs font-medium text-fw-text-strong">{t('setup.models.defaultModel')}</span>
            <Select
              data-overview-default-model
              disabled={!outline.defaultEditability.editable}
              value={outline.defaultModel}
              onChange={onChangeDefaultModel}
              className={`${modelFieldClass} mt-1 w-full`}
              options={defaultOptions}
            />
            <span className="mt-1 block text-xs text-fw-text-muted">{t('setup.models.defaultHint')}</span>
          </label>

          <label className="block">
            <span className="text-xs font-medium text-fw-text-strong">{t('setup.models.advisor')}</span>
            <Select
              data-overview-advisor-model
              disabled={outline.advisorConflict || !outline.advisorEditability.editable}
              value={outline.advisorTarget}
              onChange={(value) => onChangeAdvisorModel(value || null)}
              className={`${modelFieldClass} mt-1 w-full`}
              options={[
                { value: '', label: t('setup.models.advisorUnset') },
                ...withCurrent(concreteOptions, outline.advisorTarget),
              ]}
            />
            <span className={`mt-1 block text-xs ${outline.advisorConflict ? 'text-fw-warning' : 'text-fw-text-muted'}`}>
              {outline.advisorConflict ? t('setup.models.advisorConflict') : t('setup.models.advisorHint')}
            </span>
          </label>
        </div>

        {/* Aliases */}
        <div className="border-t border-fw-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-fw-text-strong">{t('setup.models.aliases')}</div>
              <div className="text-xs text-fw-text-muted">{t('setup.models.aliasesHint')}</div>
            </div>
            {!addingAlias && outline.providersEditability.editable && (
              <button
                type="button"
                data-add-alias-btn
                onClick={() => {
                  setAddingAlias(true)
                  setNewAliasTarget(firstOptionValue)
                  setAliasError(null)
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('setup.models.addAlias')}
              </button>
            )}
          </div>

          {outline.aliases.length > 0 && (
            <div className="mt-2.5 space-y-2">
              {outline.aliases.map((alias) => {
                const aliasCanEdit = outline.aliasEditability[alias.key]?.editable !== false
                return (
                  <div
                    key={alias.key}
                    data-alias-row={alias.key}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-fw-border bg-fw-surface-sunken/40 px-3 py-2"
                  >
                    <span className="w-24 max-w-[30%] break-all font-mono text-xs font-medium text-fw-text-strong">
                      {alias.key}
                    </span>
                    <span className="text-xs text-fw-text-muted">→</span>
                    <Select
                      aria-label={alias.key}
                      disabled={!aliasCanEdit}
                      value={alias.target}
                      onChange={(value) => onSetAlias(alias.key, value)}
                      className={`${modelInlineFieldClass} flex-1`}
                      options={withCurrent(concreteOptions, alias.target)}
                    />
                    {aliasCanEdit && (
                      <button
                        type="button"
                        aria-label={t('setup.models.removeAlias')}
                        onClick={() => onRemoveAlias(alias.key)}
                        className="inline-flex size-[30px] items-center justify-center rounded text-fw-text-muted hover:bg-fw-danger-surface hover:text-fw-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {addingAlias && (
            <div className="mt-2.5 space-y-2 rounded-lg border border-fw-accent-border bg-fw-surface-sunken/50 p-3">
              <div className="flex flex-wrap items-center justify-end gap-2">
                <input
                  type="text"
                  data-new-alias-name
                  value={newAliasName}
                  onChange={(e) => {
                    setNewAliasName(e.target.value)
                    setAliasError(null)
                  }}
                  placeholder={t('setup.models.aliasNamePlaceholder')}
                  className={`${modelInlineFieldClass} grow basis-36 font-mono`}
                />
                <Select
                  data-new-alias-target
                  aria-label={t('setup.models.addAlias')}
                  value={newAliasTarget || firstOptionValue}
                  onChange={setNewAliasTarget}
                  className={`${modelInlineFieldClass} grow basis-52`}
                  options={concreteOptions}
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-save-alias-btn
                    onClick={handleAddAliasSubmit}
                    className="h-[30px] rounded-md bg-fw-accent px-3 text-xs font-medium text-fw-accent-text"
                  >
                    {t('setup.models.add.addButton')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddingAlias(false)
                      setAliasError(null)
                    }}
                    className="rounded-md border border-fw-border px-2.5 py-1.5 text-xs text-fw-text hover:bg-fw-hover"
                  >
                    {t('setup.models.sheet.cancel')}
                  </button>
                </div>
              </div>
              {aliasError && <div className="text-xs text-fw-danger">{aliasError}</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
