import { useRef, useState } from 'react'
import { ChevronDown, Mic, Phone, Square } from 'lucide-react'
import ContextMenu from './ContextMenu'
import { useLongPress } from '../useLongPress'
import { useI18n } from '../i18n/react'
import { useVoiceMode, writeVoiceMode, type VoiceMode } from '../voiceMode'

/**
 * The composer's one voice control: dictation, live calls, or, with both available, the one used
 * last plus a menu to switch. The menu opens from the arrow beside it, a touch long press, a
 * right click or Arrow Down. Choosing a way starts it; a call still asks for confirmation.
 */
export default function ComposerVoiceButton({ inCall, dictation, call, arrow, disabled }: {
  /** A call anywhere on this page holds the microphone, also where this Session can't place one. */
  inCall: boolean
  dictation?: { recording: boolean; finalizing: boolean; toggle: () => void }
  call?: { blocked: boolean; dial: () => void }
  /** Shows the arrow; without it the button carries a corner mark. */
  arrow: boolean
  /** The Session can't take input. Recording can still be stopped. */
  disabled: boolean
}) {
  const { t } = useI18n()
  const chosen = useVoiceMode()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const arrowRef = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<'pointer' | 'keyboard' | null>(null)
  const capturing = !!dictation && (dictation.recording || dictation.finalizing)
  const both = !!dictation && !!call
  const switchable = both && !disabled && !capturing && !inCall
  const mode: VoiceMode = !dictation ? 'call' : !call ? 'dictation' : inCall ? 'call' : capturing ? 'dictation' : chosen
  const longPress = useLongPress(both ? () => setMenu('pointer') : undefined, switchable)
  if (!dictation && !call) return null

  const label = inCall ? t('composer.live.connected') : mode === 'call' ? t('composer.live.dial')
    : t(dictation!.finalizing ? 'composer.recording.finalizing' : dictation!.recording ? 'composer.recording.stop' : 'composer.recording.start')
  const tone = mode === 'call' && inCall || dictation?.finalizing ? 'bg-fw-accent-surface text-fw-accent'
    : dictation?.recording ? 'bg-fw-danger-surface text-fw-danger hover:bg-fw-danger-surface-strong'
    : 'text-fw-text-muted hover:bg-fw-hover hover:text-fw-text disabled:opacity-50'
  const openFromKey = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowDown' || !switchable) return
    event.preventDefault()
    setMenu('keyboard')
  }

  return <>
    <button
      ref={buttonRef}
      type="button"
      {...longPress('voice')}
      data-composer-voice={mode}
      data-live-dial={mode === 'call' && !inCall ? '' : undefined}
      disabled={mode === 'call' ? inCall || call!.blocked || disabled : dictation!.finalizing || inCall}
      onClick={() => mode === 'call' ? call!.dial() : dictation!.toggle()}
      onKeyDown={openFromKey}
      onContextMenu={event => {
        if (!both) return
        event.preventDefault()
        // A touch long press has its own timer; this is the right button or the Menu key.
        if (switchable && event.button === 2) setMenu('pointer')
      }}
      aria-label={label}
      aria-description={switchable && !arrow ? t('composer.voice.holdHint') : undefined}
      data-tooltip
      className={`foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full transition [-webkit-touch-callout:none] disabled:cursor-not-allowed ${tone}`}
    >
      {mode === 'call' ? <Phone size={16} aria-hidden="true" /> : dictation!.recording ? <Square size={13} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
      {switchable && !arrow && <span aria-hidden="true" data-composer-voice-mark className="foxwarm-corner-mark absolute bottom-1 right-0.5" />}
    </button>
    {both && arrow && <button
      ref={arrowRef}
      type="button"
      data-composer-voice-menu
      disabled={!switchable}
      onClick={event => setMenu(menu ? null : event.detail === 0 ? 'keyboard' : 'pointer')}
      onKeyDown={openFromKey}
      aria-label={t('composer.voice.options')}
      aria-haspopup="menu"
      aria-expanded={!!menu}
      data-tooltip
      className="-ml-1 inline-flex h-8 w-5 shrink-0 items-center justify-center rounded-full text-fw-text-muted transition hover:bg-fw-hover hover:text-fw-text disabled:cursor-not-allowed disabled:opacity-50"
    >
      <ChevronDown size={12} aria-hidden="true" />
    </button>}
    {both && <ContextMenu
      open={!!menu}
      anchor={buttonRef.current}
      trigger={arrowRef.current}
      preferredPlacement="bottom-start"
      focusOnOpen={menu === 'keyboard'}
      onClose={() => {
        // Escape and a choice return to the control a keyboard user came from.
        if (menu === 'keyboard') (arrowRef.current ?? buttonRef.current)?.focus({ preventScroll: true })
        setMenu(null)
      }}
      entries={[
        { key: 'dictation', label: t('composer.voice.dictation'), icon: <Mic size={16} />, selection: 'radio', checked: mode === 'dictation', onSelect: () => { writeVoiceMode('dictation'); dictation!.toggle() } },
        { key: 'call', label: t('composer.voice.call'), icon: <Phone size={16} />, selection: 'radio', checked: mode === 'call', disabled: call!.blocked, onSelect: () => call!.dial() },
      ]}
    />}
  </>
}
