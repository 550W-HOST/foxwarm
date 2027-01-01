import { useEffect, useState } from 'react'
import { useI18n } from '../i18n/react'
import { CopyWipe, useCopyWipe } from './CopyWipe'

// Rotating playful captions, as catalog keys (status.fox.*).

export const FOX_THINKING_PHRASES = [
  'status.fox.thinking1',
  'status.fox.thinking2',
  'status.fox.thinking3',
  'status.fox.thinking4',
  'status.fox.thinking5',
  'status.fox.thinking6',
  'status.fox.thinking7',
  'status.fox.thinking8',
  'status.fox.thinking9',
  'status.fox.thinking10',
  'status.fox.thinking11',
  'status.fox.thinking12',
  'status.fox.thinking13',
  'status.fox.thinking14',
  'status.fox.thinking15',
  'status.fox.thinking16',
  'status.fox.thinking17',
  'status.fox.thinking18',
  'status.fox.thinking19',
  'status.fox.thinking20',
  'status.fox.thinking21',
  'status.fox.thinking22',
  'status.fox.thinking23',
  'status.fox.thinking24',
  'status.fox.thinking25',
  'status.fox.thinking26',
  'status.fox.thinking27',
  'status.fox.thinking28',
  'status.fox.thinking29',
  'status.fox.thinking30',
  'status.fox.thinking31',
  'status.fox.thinking32',
] as const

export const FOX_EXEC_PHRASES = [
  'status.fox.exec1',
  'status.fox.exec2',
  'status.fox.exec3',
  'status.fox.exec4',
  'status.fox.exec5',
  'status.fox.exec6',
  'status.fox.exec7',
  'status.fox.exec8',
  'status.fox.exec9',
  'status.fox.exec10',
  'status.fox.exec11',
  'status.fox.exec12',
  'status.fox.exec13',
  'status.fox.exec14',
  'status.fox.exec15',
  'status.fox.exec16',
  'status.fox.exec17',
  'status.fox.exec18',
  'status.fox.exec19',
  'status.fox.exec20',
  'status.fox.exec21',
  'status.fox.exec22',
  'status.fox.exec23',
  'status.fox.exec24',
] as const

const next = (count: number, except?: number) => except === undefined
  ? Math.floor(Math.random() * count) : (except + 1 + Math.floor(Math.random() * (count - 1))) % count

/** The decorative phrase to show; while `active`, another one follows every 5 to 7 seconds. */
export function useFoxPhrase(active: boolean, mode: 'thinking' | 'exec' = 'thinking'): string {
  const { t } = useI18n()
  const phrases = mode === 'exec' ? FOX_EXEC_PHRASES : FOX_THINKING_PHRASES
  const [index, setIndex] = useState(() => next(phrases.length))
  useEffect(() => {
    if (!active) return
    const timeout = window.setTimeout(() => setIndex(next(phrases.length, index)), 5000 + Math.random() * 2000)
    return () => window.clearTimeout(timeout)
  }, [active, index, phrases])
  // The next time starts with another phrase.
  useEffect(() => active ? () => setIndex(shown => next(phrases.length, shown)) : undefined, [active, phrases])
  return t(phrases[index % phrases.length])
}

/** Decorative thinking copy; the accessible status stays stable during rotation. */
export default function FoxThinkingText({ label, mode = 'thinking', title }: { label?: string; mode?: 'thinking' | 'exec'; title?: string }) {
  const { t } = useI18n()
  const text = useFoxPhrase(true, mode)
  const wipe = useCopyWipe({ text, decorative: true })
  return <>
    <span className="sr-only">{label ?? t('status.thinking')}</span>
    <CopyWipe wipe={wipe} aria-hidden="true" title={title || text} />
  </>
}
