// An Agent frozen for a transfer takes no new Sessions or messages: the explanation, with Unfreeze.
import type { HTMLAttributes } from 'react'
import { useUnfreezeAgent } from '../agentTransfers'
import { useI18n } from '../i18n/react'

type Props = HTMLAttributes<HTMLDivElement> & {
  agent: string
  /** The Agent's display name, for the Unfreeze confirmation. */
  label: string
  /** Unfreeze is for administrators; other viewers get the explanation only. */
  canUnfreeze?: boolean
}

export default function FrozenAgentLine({ agent, label, canUnfreeze = true, className = '', ...rest }: Props) {
  const { t } = useI18n()
  const unfreeze = useUnfreezeAgent()
  return (
    <div {...rest} className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-fw-info ${className}`}>
      <span className="min-w-0">{t('agentCreation.frozen')}</span>
      {canUnfreeze && (
        <button type="button" data-frozen-agent-unfreeze={agent} disabled={unfreeze.busy === agent} onClick={() => void unfreeze.unfreeze(agent, label)} className="font-medium text-fw-accent hover:underline disabled:opacity-50">
          {unfreeze.busy === agent ? t('agentTransfers.unfreezing') : t('agentTransfers.unfreeze')}
        </button>
      )}
      {unfreeze.error && <span role="alert" className="basis-full text-fw-danger">{unfreeze.error.message}</span>}
    </div>
  )
}
