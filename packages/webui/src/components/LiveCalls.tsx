import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Camera, CameraOff, Captions, ChevronDown, Mic, MicOff, MonitorUp, PhoneOff, RefreshCw, ScreenShareOff, X } from 'lucide-react'
import { makeApiUrl } from '../config'
import { isMember } from '../memberAccess'
import { useHostedSpace } from '../cloudSpace'
import { MODEL_OPTIONS_CHANGED_EVENT } from '../modelOptionsLoader'
import { useI18n } from '../i18n/react'
import { useMobileChatViewport } from '../chatPreferences'
import { useLiveCall, type CallState } from '../useLiveCall'
import { ConfirmDialog } from './ConfirmDialog'
import BottomSheet from './BottomSheet'
import { tooltip } from '../tooltip'
import { writeVoiceMode } from '../voiceMode'

type Status = { enabled: boolean; service: string; model: string }
type Entry = {
  status: Status | null
  reload: () => void
  active: boolean
  recording: boolean
  registerRecording: () => () => void
  request: (session: string) => void
}
const EntryContext = createContext<Entry | null>(null)
const PanelContext = createContext<{ engine: ReturnType<typeof useLiveCall>; pending: string; request: (session: string) => void } | null>(null)
export const useLiveEntry = () => useContext(EntryContext)

// Only the call panel observes captions and tracks. All composers share page-wide
// microphone exclusion, including composers in other panes and the simple view.
export function LiveCallProvider({ children }: { children: ReactNode }) {
  const engine = useLiveCall()
  const hosted = useHostedSpace()
  const [status, setStatus] = useState<Status | null>(null)
  const [pending, request] = useState('')
  const [recorders, setRecorders] = useState(0)
  const active = !!engine.call && engine.call.phase !== 'ended' && engine.call.phase !== 'error'
  const registerRecording = useCallback(() => {
    setRecorders(n => n + 1)
    return () => setRecorders(n => n - 1)
  }, [])
  const reload = useCallback(() => {
    if (hosted || isMember()) return
    void fetch(makeApiUrl('/live/status')).then(res => res.ok ? res.json() : null).then(setStatus).catch(() => setStatus(null))
  }, [hosted])
  useEffect(() => {
    reload()
    window.addEventListener(MODEL_OPTIONS_CHANGED_EVENT, reload)
    return () => window.removeEventListener(MODEL_OPTIONS_CHANGED_EVENT, reload)
  }, [reload])
  const entry = useMemo(() => ({ status, reload, active, recording: recorders > 0, registerRecording, request }),
    [status, reload, active, recorders, registerRecording])
  const panel = useMemo(() => ({ engine, pending, request }), [engine, pending])
  return <EntryContext.Provider value={entry}>
    <PanelContext.Provider value={panel}>{children}</PanelContext.Provider>
  </EntryContext.Provider>
}

function Duration({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return <span className="shrink-0 tabular-nums text-fw-small">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
}

function Details({ call }: { call: CallState }) {
  const { t } = useI18n()
  const player = useRef<HTMLVideoElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  useEffect(() => { if (player.current) player.current.srcObject = call.preview || null }, [call.preview])
  useEffect(() => { const el = transcript.current; if (el) el.scrollTop = el.scrollHeight }, [call.captions])
  return <div className="space-y-2 px-3 pb-3 text-fw-small">
    {call.preview && <video ref={player} autoPlay playsInline muted className="mx-auto max-h-[26dvh] max-w-full rounded-fw-md" />}
    {call.source && <p className="text-fw-text-muted">{t('composer.live.frame')}</p>}
    <div ref={transcript} data-live-captions className="max-h-[30dvh] space-y-1 overflow-y-auto break-words whitespace-pre-wrap">
      {call.captions.length === 0 && <span className="text-fw-text-muted">{t('composer.live.empty')}</span>}
      {call.captions.map((line, index) => <p key={index}>
        <strong className={line.speaker === 'user' ? 'text-fw-text-muted' : 'text-fw-accent'}>{t(line.speaker === 'user' ? 'composer.live.you' : 'composer.live.assistant')} </strong>
        {line.text.trim()}
      </p>)}
    </div>
  </div>
}

const icon = 'fw-button fw-button-icon shrink-0'
const selected = `${icon} bg-fw-accent-surface text-fw-accent border-fw-accent-border`
const workKey = {
  received: 'composer.live.received', running: 'composer.live.running', approval: 'composer.live.approval',
  clarify: 'composer.live.clarify', completed: 'composer.live.completed', waiting: 'composer.live.waiting',
  failed: 'composer.live.failed', stopping: 'composer.live.stopping', stopped: 'composer.live.stopped', unavailable: 'composer.live.unavailable',
} as const

export function LiveCallPanel({ focused, open, title }: { focused?: string | null; open: (session: string) => void; title: (session: string) => string }) {
  const panel = useContext(PanelContext)
  const engine = panel?.engine
  const entry = useLiveEntry()
  const { t } = useI18n()
  const mobile = useMobileChatViewport()
  const [expanded, expand] = useState(false)
  const call = engine?.call
  useEffect(() => { expand(false) }, [focused, call?.session, call?.started])
  useEffect(() => {
    if (!expanded) return
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') expand(false) }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [expanded])
  const dialog = panel?.pending && entry?.status?.enabled && <ConfirmDialog tone="default" title={t('composer.live.start', { session: title(panel.pending) })}
    body={t('composer.live.consent', { service: entry.status.service, model: entry.status.model })}
    confirmLabel={t('composer.live.dial')} onConfirm={() => { writeVoiceMode('call'); panel.engine.dial(panel.pending) }} onClose={() => panel.request('')} />
  if (!call || !engine || !entry) return <>{dialog}</>
  const { controls, dismiss } = engine
  const { phase, session, source } = call
  const ongoing = phase === 'connected'
  const name = title(session)
  const busy = ['received', 'running', 'approval', 'stopping', 'unavailable'].includes(call.work || '')
  const message = phase === 'permission' ? t('composer.live.permission')
    : phase === 'closing' ? t('composer.live.closing') : phase === 'connecting' ? t('composer.live.connecting')
    : phase === 'ended' ? t(busy ? 'composer.live.continues' : 'composer.live.ended')
    : phase === 'error' ? null : call.interrupted ? t('composer.live.interrupted') : null
  const mic = t(call.muted ? 'composer.live.unmute' : 'composer.live.mute')
  const camera = t(source === 'camera' ? 'composer.live.cameraOff' : 'composer.live.camera')
  const screen = t(source === 'screen' ? 'composer.live.screenOff' : 'composer.live.screen')
  const showDetails = expanded && ongoing
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const buttons = ongoing && controls && <>
    {call.canVideo && <>
      <button type="button" data-live-camera disabled={call.switching} data-tooltip aria-label={camera} className={source === 'camera' ? selected : icon}
        onClick={() => void controls.setVideo(source === 'camera' ? undefined : 'camera')}>
        {source === 'camera' ? <CameraOff size={17} /> : <Camera size={17} />}
      </button>
      {mobile && source === 'camera' && <button type="button" className={icon} disabled={call.switching} aria-label={t('composer.live.flip')} data-tooltip
        onClick={() => void controls.setVideo('camera', call.facing === 'environment' ? 'user' : 'environment')}><RefreshCw size={17} /></button>}
      {canShare && <button type="button" data-live-screen disabled={call.switching} data-tooltip aria-label={screen} className={source === 'screen' ? selected : icon}
        onClick={() => void controls.setVideo(source === 'screen' ? undefined : 'screen')}>
        {source === 'screen' ? <ScreenShareOff size={17} /> : <MonitorUp size={17} />}
      </button>}
    </>}
    {busy && <button type="button" className="fw-button fw-button-danger" disabled={call.work === 'stopping' || call.work === 'unavailable'} onClick={controls.stop}>{t('composer.live.stop')}</button>}
  </>
  const row = <div data-live-state={phase} data-live-source={source} className="space-y-1.5 p-2">
    <div className="flex items-center gap-1.5">
      <button type="button" className="min-w-0 flex-1 truncate px-1 text-left font-medium text-fw-text-strong hover:underline" {...tooltip({ detail: t('composer.live.return', { session: name }) })}
        onClick={() => { expand(false); open(session) }}>{name}</button>
      {ongoing && <span className="inline-flex items-center gap-1.5 text-fw-small text-fw-accent">
        <span className="size-2 rounded-full bg-fw-accent" />{t('composer.live.connected')}
        {call.started && <Duration since={call.started} />}
      </span>}
      {entry.active && controls ? <>
        {ongoing && <>
          <button type="button" className={icon} data-live-expand aria-expanded={showDetails} aria-label={t('composer.live.details')} data-tooltip onClick={() => expand(!showDetails)}>
            {showDetails ? <ChevronDown size={17} /> : <Captions size={17} />}
          </button>
          <button type="button" data-live-mic className={call.muted ? `${icon} fw-button-danger` : icon} data-tooltip aria-label={mic} onClick={controls.toggleMic}>
            {call.muted ? <MicOff size={17} /> : <Mic size={17} />}
          </button>
        </>}
        {!mobile && buttons}
        <button type="button" data-live-hangup className={`${icon} fw-button-danger`} data-tooltip aria-label={t('composer.live.hangup')}
          disabled={phase === 'closing'} onClick={controls.hangup}><PhoneOff size={17} /></button>
      </> : <>
        {entry.status?.enabled && <button type="button" className="fw-button" disabled={entry.recording} onClick={() => entry.request(session)}>{t('composer.live.redial')}</button>}
        <button type="button" className={icon} aria-label={t('composer.live.dismiss')} data-tooltip onClick={dismiss}><X size={16} /></button>
      </>}
    </div>
    {mobile && ongoing && (call.canVideo || busy) && <div className="flex flex-wrap items-center justify-end gap-1.5">{buttons}</div>}
    {(message || call.problem || call.blocked || ongoing && call.work) && <div role="status" className="flex flex-wrap items-center gap-x-2 px-1 text-fw-small text-fw-text-muted">
      {message && <span>{message}</span>}
      {call.problem && <span className="text-fw-warning">{t(call.problem)}</span>}
      {ongoing && call.work && call.work in workKey && <span>{t(workKey[call.work as keyof typeof workKey])}</span>}
      {call.blocked && ongoing && <button type="button" className="fw-button" onClick={controls?.play}>{t('composer.live.play')}</button>}
    </div>}
  </div>
  if (mobile && showDetails) return <>{dialog}<BottomSheet aria-label={t('composer.live.details')} heading={row} onClose={() => expand(false)}>
    <Details call={call} />
  </BottomSheet></>
  return <>{dialog}<section aria-label={t('composer.live.dial')} className="fixed left-1/2 z-40 w-[min(36rem,calc(100vw-1rem))] -translate-x-1/2 rounded-fw-lg border border-fw-border bg-fw-surface-raised text-fw-ui text-fw-text shadow-fw-float"
    style={{ top: 'calc(var(--foxwarm-app-top-offset) + var(--foxwarm-safe-area-top) + 4rem)' }}>
    {row}
    {showDetails && <Details call={call} />}
  </section></>
}
