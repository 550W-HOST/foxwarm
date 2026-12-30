import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRightLeft, ChevronDown } from 'lucide-react'
import { isExternalRuntime, runtimeChoices, type RuntimeChoice } from '../agentCreation'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { isMember } from '../memberAccess'
import { isPrimaryPointerCoarse } from '../pointerQueries'
import { buildRuntimeSwitchMenu, RUNTIME_SWITCH_BLOCK_KEYS, sessionRuntimeSelection, type RuntimeSwitchMenuModel, type RuntimeSwitchSessionLike, type RuntimeSwitchTarget } from '../runtimeSwitch'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import RuntimeSwitchDialog from './RuntimeSwitchDialog'

type RuntimeSwitchControl = {
  menu: RuntimeSwitchMenuModel | null
  /** Read again which runtimes are available; called whenever the entry is shown. */
  refresh: () => void
  /** Open the runtime menu at `anchor`; `ownTrigger` also closes it with a second press. */
  openMenu: (anchor: HTMLElement, ownTrigger?: boolean) => void
}

const RuntimeSwitchContext = createContext<RuntimeSwitchControl | null>(null)

/** Null when this Session's runtime can't be switched here. */
export function useRuntimeSwitch(): RuntimeSwitchControl | null {
  return useContext(RuntimeSwitchContext)
}

// The last known answer, so the entry is there at once when another picker opens.
let knownChoices: RuntimeChoice[] | null = null

const PICKER_TRIGGER = '.foxwarm-model-selector-trigger, [data-runtime-switch-trigger]'

/**
 * Owns the runtime menu and confirmation dialog of a Chat's composer. They live above the model
 * pickers because a switch replaces the picker they were opened from.
 */
export function RuntimeSwitchProvider({ sessionId, session, children }: {
  sessionId: string
  session: RuntimeSwitchSessionLike | null | undefined
  children: ReactNode
}) {
  const { t } = useI18n()
  const allowed = !isMember()
  const [choices, setChoices] = useState(knownChoices)
  const [menuAt, setMenuAt] = useState<{ sessionId: string; anchor: HTMLElement; ownTrigger: boolean } | null>(null)
  const [prompt, setPrompt] = useState<{ sessionId: string; fromLabel: string; target: RuntimeSwitchTarget; pane: Element | null } | null>(null)
  // A made switch whose new picker hasn't taken over the focus yet.
  const [switched, setSwitched] = useState<{ sessionId: string; value: string; pane: Element | null } | null>(null)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  const refresh = useCallback(() => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    void fetch(`${API_BASE_PATH}/setup/status`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!payload || controller.signal.aborted) return
        knownChoices = runtimeChoices(payload.capabilities)
        setChoices(knownChoices)
      })
      .catch(() => {})
  }, [])

  // An external Session can always return to Foxwarm, even before the other choices are known.
  const menu = useMemo(() => allowed
    ? buildRuntimeSwitchMenu(session, choices ?? (isExternalRuntime(session?.runtime) ? [] : null))
    : null, [allowed, session, choices])

  const openMenu = useCallback((anchor: HTMLElement, ownTrigger = false) => {
    setMenuAt(current => ownTrigger && current?.anchor === anchor ? null : { sessionId, anchor, ownTrigger })
  }, [sessionId])
  const control = useMemo(() => allowed ? { menu, refresh, openMenu } : null, [allowed, menu, refresh, openMenu])

  // The switch removes the trigger that had the focus. Its replacement in the same pane takes it,
  // unless the user has already moved on.
  const current = session ? sessionRuntimeSelection(session) : null
  useLayoutEffect(() => {
    if (!switched || prompt) return
    if (switched.sessionId === sessionId && switched.value !== current) return
    setSwitched(null)
    const unfocused = () => !document.activeElement || document.activeElement === document.body
    if (switched.sessionId !== sessionId || !unfocused()) return
    switched.pane?.querySelector<HTMLElement>(PICKER_TRIGGER)?.focus({ preventScroll: true })
    // Focusing the input on a phone would raise its keyboard.
    if (unfocused() && !isPrimaryPointerCoarse()) switched.pane?.querySelector<HTMLElement>('.foxwarm-chat-composer-textarea')?.focus({ preventScroll: true })
  }, [switched, prompt, current, sessionId])

  const open = menuAt?.sessionId === sessionId && menu ? menuAt : null
  const blockedKey = menu?.blocked ? RUNTIME_SWITCH_BLOCK_KEYS[menu.blocked] : null
  const entries: ContextMenuEntry[] = !menu ? [] : [
    ...menu.targets.map(target => ({
      key: `runtime-option-${target.value}`,
      label: target.available || target.current ? target.label : t('agentCreation.runtimeUnavailableOption', { name: target.label }),
      checked: target.current,
      selection: 'radio' as const,
      disabled: !target.current && (!target.available || blockedKey !== null),
      disabledNote: target.available && blockedKey ? 'runtime-switch-blocked' : undefined,
      onSelect: target.current ? undefined : () => {
        // The dialog returns focus to what had it when it opened.
        open?.anchor.focus({ preventScroll: true })
        setPrompt({ sessionId, fromLabel: menu.currentLabel, target, pane: open?.anchor.closest('[data-chat-session-id]') ?? null })
      },
    })),
    ...(blockedKey ? [{ key: 'runtime-switch-blocked', type: 'note' as const, label: t(blockedKey) }] : []),
  ]

  return (
    <RuntimeSwitchContext.Provider value={control}>
      {children}
      <ContextMenu
        open={!!open}
        entries={entries}
        anchor={open?.anchor}
        trigger={open?.ownTrigger ? open.anchor : null}
        title={t('composer.runtimeSwitch.title')}
        focusOnOpen
        onClose={() => {
          const focused = document.activeElement
          if (!focused || focused === document.body || focused.closest('[role="menu"]')) open?.anchor.focus({ preventScroll: true })
          setMenuAt(null)
        }}
      />
      {prompt?.sessionId === sessionId && allowed && (
        <RuntimeSwitchDialog
          key={`${prompt.sessionId}:${prompt.target.value}`}
          sessionId={prompt.sessionId}
          currentLabel={prompt.fromLabel}
          target={prompt.target}
          onSwitched={() => setSwitched({ sessionId, value: prompt.target.value, pane: prompt.pane })}
          onClose={() => setPrompt(null)}
        />
      )}
    </RuntimeSwitchContext.Provider>
  )
}

/**
 * The quiet entry at the end of a picker's footer: names the current runtime and replaces the
 * picker with the runtime menu at the same trigger. Hidden without an alternative.
 */
export function RuntimeSwitchEntry({ trigger, onOpen }: { trigger: HTMLElement | null; onOpen: () => void }) {
  const { t } = useI18n()
  const control = useRuntimeSwitch()
  const refresh = control?.refresh
  useEffect(() => { refresh?.() }, [refresh])
  if (!control?.menu) return null
  // The wrapper aligns it: the touch target sets the button's own margins.
  return (
    <span className="ml-auto flex min-w-0"><button
      type="button"
      data-runtime-switch-entry
      aria-haspopup="menu"
      onClick={() => {
        if (!trigger) return
        trigger.focus({ preventScroll: true })
        onOpen()
        control.openMenu(trigger)
      }}
      className="foxwarm-touch-target inline-flex h-8 min-w-0 items-center gap-1.5 rounded-fw-control px-2 text-fw-small text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
    >
      <ArrowRightLeft aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{t('composer.runtimeSwitch.current', { name: control.menu.currentLabel })}</span>
      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
    </button></span>
  )
}
