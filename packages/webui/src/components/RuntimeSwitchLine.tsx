import { useI18n } from '../i18n/react'
import { formatRuntimeSwitchLine, type RuntimeSwitchInfo } from '../runtimeSwitch'

/** One subtle localized line marking a runtime switch between ordinary timeline rows. */
export default function RuntimeSwitchLine({ info }: { info: RuntimeSwitchInfo }) {
  useI18n()
  return (
    <div
      data-runtime-switch-line
      data-runtime-switch-from={info.from}
      data-runtime-switch-to={info.to}
      className="my-2 flex w-full min-w-0 items-center gap-2 text-fw-small text-fw-text-muted"
    >
      <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-fw-border" />
      <span className="min-w-0 break-words text-center">{formatRuntimeSwitchLine(info)}</span>
      <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-fw-border" />
    </div>
  )
}
