import { useMemo, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { EFFORT_LEVELS, modelKeyChoices, type EffectivePreview, type ModelsYamlOutline, type SessionDefaultField } from '../setupModels'
import { modelInlineFieldClass } from './modelUiHelpers'
import { allowedOr, formatEffortLabel, ModelPicker, type ModelOption } from './ModelPicker'
import { resolveModelTriggerDisplayName } from './modelFilter'
import Select, { type SelectOption } from './Select'

// Bare one-model provider keys and values outside the current preview remain selectable.
function withCurrent(options: SelectOption[], value: string) {
  return value && !options.some((option) => option.value === value) ? [{ value, label: value }, ...options] : options
}

const VALID_ALIAS_NAME = /^[A-Za-z0-9._-]+$/

export interface ModelKeysCardProps {
  outline: Extract<ModelsYamlOutline, { ok: true }>
  platformKeys: readonly string[]
  /** The latest `/effective` answer and the YAML it was computed from; it labels own models only for `yaml`. */
  preview: { yaml: string; data: EffectivePreview } | null
  /** The current models YAML, which `outline` describes. */
  yaml: string
  onChangeDefault: (field: SessionDefaultField, value: string | null) => void
  onChangeAdvisorModel: (modelKey: string | null) => void
  onSetAlias: (aliasKey: string, targetKey: string) => void
  onRemoveAlias: (aliasKey: string) => void
}

/**
 * Management › Models: the tenant's default model, advisor and aliases. They live in the tenant's
 * own models file and can point at its own or at platform models, so both Models views show this
 * card. Keep Advisor reachable after its last provider was removed so it can be unset.
 */
export default function ModelKeysCard({ outline, platformKeys, preview, yaml, onChangeDefault, onChangeAdvisorModel, onSetAlias, onRemoveAlias }: ModelKeysCardProps) {
  const { t } = useI18n()
  const [addingAlias, setAddingAlias] = useState(false)
  const [newAliasName, setNewAliasName] = useState('')
  const [newAliasTarget, setNewAliasTarget] = useState('')
  const [aliasError, setAliasError] = useState<string | null>(null)

  // Read-only platform models are valid destinations, never editable provider rows.
  const concreteOptions = useMemo(() => modelKeyChoices(outline, preview, yaml, platformKeys), [outline, preview, yaml, platformKeys])

  const { sessionDefaults: defaults } = outline
  const effective = preview?.yaml === yaml ? preview.data : null
  // Even while a preview is pending or invalid, offer only keys from this draft and the platform.
  const options = useMemo(() => {
    const known = new Map(effective?.options?.map(option => [option.key, option]))
    const choices: ModelOption[] = concreteOptions.map(({ value: key }) => known.get(key) ?? { key, label: key })
    for (const alias of outline.aliases.concat(outline.advisorTarget ? [{ key: 'advisor', target: outline.advisorTarget }] : [])) {
      choices.push(known.get(alias.key) ?? { key: alias.key, label: alias.key, providerType: 'alias', targets: [alias.target] })
    }
    for (const route of outline.otherEntries) {
      if (route.kind === 'virtual') choices.push(known.get(route.key) ?? { key: route.key, label: route.key, providerType: route.virtualType, isVirtual: true })
    }
    return choices
  }, [effective, concreteOptions, outline])
  if (!concreteOptions.length && !outline.advisorTarget) {
    return effective?.ignoredDefaultModel !== undefined
      ? <div role="status" className="break-words text-fw-small text-fw-warning">{t('setup.models.missingDefaultEmpty', { model: effective.ignoredDefaultModel })}</div>
      : null
  }
  const firstOptionValue = concreteOptions[0]?.value
  const concrete = options.filter(option => !option.isVirtual && option.providerType !== 'alias')
  const canonical = (key: string | null) => {
    if (!key || options.some(option => option.key === key)) return key
    const members = concrete.filter(option => option.providerKey === key)
    return members.length === 1 ? members[0].key : key
  }
  const defaultKey = effective?.defaultKey || canonical(defaults.default.value) || null
  const picker = (child: boolean) => {
    const modelField = child ? 'defaultChildModel' : 'default'
    const effortField = child ? 'defaultChildEffort' : 'defaultEffort'
    const title = child ? t('setup.models.defaultChildModel') : t('setup.models.defaultModel')
    const fallback = child ? t('setup.models.followParent') : platformKeys.length ? t('platformModels.defaultModel') : undefined
    const missing = child ? effective?.ignoredDefaultChildModel : effective?.ignoredDefaultModel
    const selected = missing === undefined ? canonical(defaults[modelField].value) : child ? null : defaultKey
    const resolved = selected || defaultKey
    const model = options.find(option => option.key === resolved)
    // A session may use any model. A child is constrained only by an explicit child target.
    const constrained = child && !!selected
    const allowed = constrained ? model?.allowedEfforts ?? [] : [...EFFORT_LEVELS]
    const value = defaults[effortField].value
    const automatic = child ? allowedOr(defaults.defaultEffort.value, allowed, model?.defaultEffort) : model?.defaultEffort
    const active = allowedOr(value, allowed, automatic)
    const name = resolveModelTriggerDisplayName(resolved, options)
    const stale = value && allowed.length && !allowed.includes(value)
      ? t('composer.effort.staleCurrent', { effort: formatEffortLabel(value), fallback: formatEffortLabel(active || 'default') })
      : null
    return (
      <div className="min-w-0 space-y-1">
        <div className="text-fw-control font-medium text-fw-text-strong">{title}</div>
        <ModelPicker
          triggerAttributes={{ [child ? 'data-overview-child-model' : 'data-overview-default-model']: true, 'aria-label': title }}
          triggerName={(!selected && fallback) || name || t('composer.model.fallback')}
          triggerEffort={formatEffortLabel(value || active || 'default')}
          disabled={!defaults[modelField].editable}
          options={options}
          current={{
            title, selected, resolved, onSelect: key => onChangeDefault(modelField, key),
            fallback: fallback ? { label: fallback, follow: child } : undefined,
            effort: {
              value, allowed, effective: active, automatic, stale,
              disabled: !defaults[effortField].editable || allowed.length === 0,
              policy: child ? 'parent' : 'model',
              onCommit: next => onChangeDefault(effortField, next),
            },
          }}
        />
        {missing !== undefined
          ? <div role="status" className="break-words text-fw-small text-fw-warning">{child
            ? t('setup.models.missingChildModel', { model: missing })
            : t('setup.models.missingDefaultModel', { model: missing, fallback: defaultKey || '' })}</div>
          : <div className="text-fw-small text-fw-text-muted">{child ? t('setup.models.childHint') : t('setup.models.defaultHint')}</div>}
      </div>
    )
  }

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
    <div data-model-keys className="overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface">
      <div className="border-b border-fw-border px-4 py-3">
        <h3 className="text-fw-ui font-semibold text-fw-text-strong">{t('setup.models.keysTitle')}</h3>
      </div>
      <div className="space-y-4 p-4">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-4">
          {firstOptionValue && picker(false)}
          {firstOptionValue && picker(true)}
          <div className="min-w-0 space-y-1">
            <div className="text-fw-control font-medium text-fw-text-strong">{t('setup.models.advisor')}</div>
            <ModelPicker
              triggerAttributes={{ 'data-overview-advisor-model': true, 'aria-label': t('setup.models.advisor') }}
              triggerName={resolveModelTriggerDisplayName(canonical(outline.advisorTarget), concrete) || t('setup.models.advisorUnset')}
              disabled={outline.advisorConflict || !outline.advisorEditability.editable}
              options={concrete}
              current={{
                title: t('setup.models.advisor'), selected: canonical(outline.advisorTarget) || null,
                resolved: canonical(outline.advisorTarget) || null,
                fallback: { label: t('setup.models.advisorUnset') }, onSelect: onChangeAdvisorModel,
              }}
            />
            <div className={`text-fw-small ${outline.advisorConflict ? 'text-fw-warning' : 'text-fw-text-muted'}`}>
              {outline.advisorConflict ? t('setup.models.advisorConflict') : t('setup.models.advisorHint')}
            </div>
          </div>
        </div>

        {/* Aliases: search's "Model aliases" scrolls here. */}
        <div data-model-aliases tabIndex={-1} className="border-t border-fw-border pt-3 outline-none">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-fw-text-strong">{t('setup.models.aliases')}</div>
              <div className="text-xs text-fw-text-muted">{t('setup.models.aliasesHint')}</div>
            </div>
            {firstOptionValue && !addingAlias && outline.providersEditability.editable && (
              <button
                type="button"
                data-add-alias-btn
                onClick={() => {
                  setAddingAlias(true)
                  setNewAliasTarget(firstOptionValue)
                  setAliasError(null)
                }}
                className="fw-button fw-button-secondary fw-button-compact shrink-0 whitespace-nowrap"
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
                        aria-label={t('setup.models.removeAlias')} data-tooltip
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
