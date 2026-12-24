import { useCallback, useEffect, useRef, useState } from 'react'
import { makeWebSocketUrl } from './config'

export type Source = 'camera' | 'screen'
type Facing = 'user' | 'environment'
type Caption = { speaker: 'user' | 'assistant'; text: string; end: number }
type Problem = 'composer.live.network' | 'composer.live.micLost' | 'composer.live.micDenied' | 'composer.live.videoError'
  | 'composer.live.cameraLost' | 'composer.live.busy' | 'composer.live.createError' | 'composer.live.serviceError'
export type CallState = {
  session: string
  phase: 'permission' | 'connecting' | 'connected' | 'closing' | 'ended' | 'error'
  started?: number
  muted: boolean
  blocked?: boolean
  interrupted?: boolean
  canVideo?: boolean
  source?: Source
  facing?: Facing
  preview?: MediaStream
  switching?: boolean
  problem?: Problem
  work?: string
  captions: Caption[]
}

function gather(peer: RTCPeerConnection) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise<void>(resolve => {
    function finish() {
      clearTimeout(timer)
      peer.removeEventListener('icegatheringstatechange', changed)
      resolve()
    }
    function changed() { if (peer.iceGatheringState === 'complete') finish() }
    const timer = window.setTimeout(finish, 8000)
    peer.addEventListener('icegatheringstatechange', changed)
  })
}

function capture(video: HTMLVideoElement) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(video.videoWidth * scale)
  canvas.height = Math.round(video.videoHeight * scale)
  const context = canvas.getContext('2d')
  if (!context) return
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.85).split(',')[1]
}

// One attempt owns every callback, pending capture and track, even when the initiating
// composer goes away. A late media permission result can only clean up its own tracks.
function connect(session: string, update: React.Dispatch<React.SetStateAction<CallState | null>>) {
  const socket = new WebSocket(makeWebSocketUrl(`/sessions/${encodeURIComponent(session)}/live`))
  const audio = new Audio()
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  let peer: RTCPeerConnection | undefined, tx: RTCRtpTransceiver | undefined
  let mic: MediaStreamTrack | undefined, track: MediaStreamTrack | undefined
  let generation = 0, switching = false, closing = false, closed = false
  let failure: Problem | undefined, connected = false, disconnectTimer = 0
  let timeout = window.setTimeout(() => hangup('composer.live.network'), 15000)
  const patch = (change: Partial<CallState>) => {
    if (!closed) update(old => old && { ...old, ...change })
  }
  const send = (message: object) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)) }
  function silence() {
    if (mic) mic.enabled = false
    track?.stop(); track = undefined
    video.srcObject = null
    audio.pause(); audio.srcObject = null
  }
  function finish(reason?: Problem) {
    if (closed) return
    closed = closing = true
    clearTimeout(timeout); clearTimeout(disconnectTimer)
    silence(); mic?.stop(); peer?.close(); socket.close()
    const problem = failure || reason
    update(old => old && { session, phase: problem ? 'error' : 'ended', problem, muted: true, work: old.work, captions: [] })
  }
  function hangup(reason?: Problem) {
    if (closing) return
    closing = true
    failure = reason
    clearTimeout(timeout); clearTimeout(disconnectTimer)
    silence()
    patch({ phase: 'closing', problem: undefined, preview: undefined, source: undefined, muted: true })
    if (socket.readyState !== WebSocket.OPEN || !peer) { finish(); return }
    // Keep muted RTC alive until Main has requested upstream settlement.
    send({ type: 'hangup' })
    timeout = window.setTimeout(() => finish(), 4200)
  }
  function play() {
    void audio.play().then(() => patch({ blocked: false }), () => patch({ blocked: true }))
  }
  async function offer(iceServers?: RTCIceServer[]) {
    clearTimeout(timeout)
    patch({ phase: 'permission' })
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      if (closing) { stream.getTracks().forEach(t => t.stop()); return }
      mic = stream.getAudioTracks()[0]
      mic.onended = () => hangup('composer.live.micLost')
      mic.onmute = () => patch({ interrupted: true })
      mic.onunmute = () => patch({ interrupted: false })
    } catch { hangup('composer.live.micDenied'); return }
    patch({ phase: 'connecting' })
    timeout = window.setTimeout(() => hangup('composer.live.network'), 35000)
    try {
      const rtc = peer = new RTCPeerConnection({ iceServers })
      rtc.addTrack(mic)
      const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs
      if (codecs?.some(codec => codec.mimeType.toLowerCase() === 'video/h264')) {
        tx = rtc.addTransceiver('video', { direction: 'sendonly' })
      }
      const events = rtc.createDataChannel('oai-events')
      events.onmessage = e => { if (JSON.parse(e.data).type === 'session.closed') silence() }
      rtc.ontrack = e => {
        if (closing || e.track.kind !== 'audio') return
        audio.srcObject = new MediaStream([e.track]); play()
      }
      rtc.onconnectionstatechange = () => {
        if (closing) return
        switch (rtc.connectionState) {
          case 'connected':
            clearTimeout(timeout); clearTimeout(disconnectTimer)
            patch({ phase: 'connected', ...(!connected && { started: Date.now() }), canVideo: tx?.currentDirection === 'sendonly' })
            connected = true
            break
          case 'disconnected':
            patch({ phase: 'connecting' })
            disconnectTimer = window.setTimeout(() => hangup('composer.live.network'), 6000)
            break
          case 'failed': case 'closed': hangup('composer.live.network'); break
        }
      }
      await rtc.setLocalDescription(await rtc.createOffer())
      await gather(rtc)
      if (closing) return
      const sdp = rtc.localDescription?.sdp
      if (!sdp || !/^a=candidate:/m.test(sdp)) { hangup('composer.live.network'); return }
      send({ type: 'offer', sdp })
    } catch { hangup('composer.live.network') }
  }
  function changed(source?: Source, facing?: Facing) {
    const preview = track && new MediaStream([track])
    video.srcObject = preview || null
    if (preview) void video.play().catch(() => {})
    patch({ source, preview, facing, problem: undefined })
    send({ type: 'video', source: source ?? null, generation: ++generation })
  }
  async function setVideo(source?: Source, flipTo?: Facing) {
    if (closing || !tx || switching) return
    switching = true
    patch({ switching: true, problem: undefined })
    let next: MediaStreamTrack | undefined
    try {
      if (!source) {
        track?.stop(); track = undefined
        changed()
        await tx.sender.replaceTrack(null)
        return
      }
      const camera = (facingMode: ConstrainDOMString) =>
        navigator.mediaDevices.getUserMedia({ video: { facingMode }, audio: false })
      let stream: MediaStream, facing: Facing = flipTo ?? 'user', restored = false
      if (source === 'screen') {
        // getDisplayMedia must be invoked in the original button gesture.
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      } else if (flipTo) {
        // Phones may only open one camera at a time.
        track?.stop(); track = undefined
        changed()
        try { stream = await camera({ exact: flipTo }) }
        catch {
          if (closing) return
          facing = flipTo === 'user' ? 'environment' : 'user'
          stream = await camera({ ideal: facing })
          restored = true
        }
      } else stream = await camera({ ideal: facing })
      next = stream.getVideoTracks()[0]
      if (closing) { next.stop(); return }
      if (!stream.active) throw new Error('Inactive capture')
      await tx.sender.replaceTrack(next)
      if (closing) { next.stop(); return }
      track?.stop(); track = next
      const actual = next.getSettings().facingMode
      changed(source, actual === 'user' || actual === 'environment' ? actual : facing)
      if (restored) patch({ problem: 'composer.live.videoError' })
      const ended = () => {
        if (closing || track !== next) return
        track = undefined
        changed()
        void tx?.sender.replaceTrack(null).catch(() => {})
      }
      track.onended = ended
      if (track.readyState === 'ended') ended()
    } catch (error) {
      next?.stop()
      if (closing) return
      if (flipTo) {
        await tx.sender.replaceTrack(null).catch(() => {})
        patch({ problem: 'composer.live.cameraLost' })
      } else if (!(source === 'screen' && error instanceof DOMException && error.name === 'NotAllowedError'))
        patch({ problem: 'composer.live.videoError' })
    } finally {
      switching = false
      patch({ switching: false })
    }
  }
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data)
    if (msg.type === 'closed') { finish(); return }
    if (closing) return
    switch (msg.type) {
      case 'ready': void offer(msg.iceServers || undefined); break
      case 'answer':
        void peer?.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => hangup('composer.live.network'))
        break
      case 'error':
        finish(msg.code === 'busy' ? 'composer.live.busy'
          : msg.code === 'create' ? 'composer.live.createError'
          : msg.code === 'attach' || msg.code === 'sideband' || msg.code === 'upstream' ? 'composer.live.serviceError'
          : 'composer.live.network')
        break
      case 'work': patch({ work: msg.state }); break
      case 'caption':
        update(old => {
          if (!old) return old
          const last = old.captions.at(-1)
          const join = last && msg.speaker === last.speaker && msg.start - last.end < 1500
          const line = { speaker: msg.speaker, end: msg.end, text: ((join ? last.text : '') + msg.text).slice(-1800) }
          return { ...old, captions: [...(join ? old.captions.slice(0, -1) : old.captions).slice(-59), line] }
        })
        break
      case 'frame': {
        if (msg.generation !== generation || !track) break
        let data: string | undefined
        if (track.readyState === 'live' && !track.muted) {
          try { data = capture(video) } catch { /* reply without an image */ }
        }
        send({ type: 'frame', id: msg.id, generation, data })
        break
      }
    }
  }
  socket.onclose = () => finish(closing ? undefined : 'composer.live.network')
  return {
    hangup: () => hangup(), dispose: () => finish(), play, setVideo,
    stop: () => send({ type: 'stop' }),
    toggleMic() { if (mic && !closing) { mic.enabled = !mic.enabled; patch({ muted: !mic.enabled }) } },
  }
}

export function useLiveCall() {
  const [call, setCall] = useState<CallState | null>(null)
  const attempt = useRef<ReturnType<typeof connect> | null>(null)
  const dial = useCallback((session: string) => {
    attempt.current?.dispose()
    setCall({ session, phase: 'connecting', muted: false, captions: [] })
    try { attempt.current = connect(session, setCall) }
    catch { setCall({ session, phase: 'error', problem: 'composer.live.network', muted: true, captions: [] }) }
  }, [])
  useEffect(() => {
    const dispose = () => attempt.current?.dispose()
    window.addEventListener('pagehide', dispose)
    return () => { window.removeEventListener('pagehide', dispose); dispose() }
  }, [])
  return { call, dial, controls: attempt.current, dismiss: () => setCall(null) }
}
