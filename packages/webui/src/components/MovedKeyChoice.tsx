import { useI18n } from '../i18n/react'
import SecretInput from './SecretInput'

export type MovedKey = 'new' | 'keep' | 'none'

const optionText = { new: 'setup.models.key.moveNew', keep: 'setup.models.key.moveKeep', none: 'setup.models.key.moveNone' } as const

/** The address changed under a saved key: enter that address's key, or say that the old one goes there too. */
export default function MovedKeyChoice({ id, options, choice, onChoice, value, onChange, disabled }: {
  id: string
  options: readonly MovedKey[]
  choice: MovedKey
  onChoice: (choice: MovedKey) => void
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  return (
    <fieldset data-moved-key disabled={disabled} aria-label={t('setup.models.providerDialog.apiKey')} className="space-y-2 rounded-fw-md border border-fw-border bg-fw-surface-sunken px-3 py-2.5 text-fw-control text-fw-text">
      <p className="text-fw-small text-fw-text-muted">{t('setup.models.key.moved')}</p>
      {options.map((option) => (
        <div key={option}>
          <label className="flex cursor-pointer items-start gap-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:items-center">
            <input type="radio" name={`${id}-choice`} data-moved-key-choice={option} checked={choice === option} onChange={() => onChoice(option)} className="mt-1 [@media(pointer:coarse)]:mt-0" />
            <span>{t(optionText[option])}</span>
          </label>
          {option === 'new' && choice === 'new' && (
            <SecretInput
              id={id}
              className="mt-1.5"
              value={value}
              onChange={onChange}
              submitOnEnter
              aria-label={t('setup.models.key.new')}
              placeholder={t('setup.models.add.apiKeyPlaceholder')}
            />
          )}
        </div>
      ))}
    </fieldset>
  )
}
