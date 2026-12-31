import { useSyncExternalStore } from 'react'

/**
 * What the composer's voice button does when dictation and live calls are both available: the one
 * used last in this browser. A call counts once it's confirmed, so a canceled confirmation leaves
 * the button as it was.
 */
export type VoiceMode = 'dictation' | 'call'

const STORAGE_KEY = 'foxwarm_voice_mode_v1'
const EVENT = 'foxwarm-voice-mode'

const readVoiceMode = (): VoiceMode => {
  try { return localStorage.getItem(STORAGE_KEY) === 'call' ? 'call' : 'dictation' } catch { return 'dictation' }
}

export const writeVoiceMode = (mode: VoiceMode) => {
  localStorage.setItem(STORAGE_KEY, mode)
  window.dispatchEvent(new Event(EVENT))
}

const subscribe = (notify: () => void) => {
  const storage = (event: StorageEvent) => { if (event.key === null || event.key === STORAGE_KEY) notify() }
  window.addEventListener(EVENT, notify)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(EVENT, notify)
    window.removeEventListener('storage', storage)
  }
}

export const useVoiceMode = (): VoiceMode => useSyncExternalStore(subscribe, readVoiceMode, () => 'dictation')
