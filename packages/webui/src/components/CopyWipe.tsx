import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type MutableRefObject } from 'react'

const WIPE_MS = 450
const EASING = 'cubic-bezier(.4, 0, .2, 1)'
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export interface WipeCopy {
  text: string
  /** Playful copy that says nothing about the work: shown at reduced opacity. */
  decorative?: boolean
  /** A label with counters or a countdown: when only its numbers change, they change in place. */
  counts?: boolean
  /** Not settled yet, such as while a Session loads: no wipe from it or to it. */
  still?: boolean
}
interface Layer extends WipeCopy {
  id: number
  /** When its left-to-right reveal began; absent for copy that was simply there. */
  entered?: number
  /** When the next copy began to replace it. */
  left?: number
}
interface WipeState { id: number; layers: Layer[] }
export interface CopyWipeState { layers: readonly Layer[]; width: MutableRefObject<number | undefined> }

const withoutNumbers = (text: string) => text.replace(/\d+/g, '0')
const sameCopy = (a: WipeCopy, b: WipeCopy) => !!a.decorative === !!b.decorative
  && (a.text === b.text || !!a.counts && !!b.counts && withoutNumbers(a.text) === withoutNumbers(b.text))
const canMove = () => typeof window !== 'undefined' && document.visibilityState === 'visible' && !matchMedia('(prefers-reduced-motion: reduce)').matches

function advance({ id, layers }: WipeState, copy: WipeCopy | null): WipeState {
  const current = layers.at(-1)
  if (!copy) return { id, layers: [] }
  if (current && sameCopy(current, copy)) return { id, layers: [...layers.slice(0, -1), { ...copy, id: current.id, entered: current.entered }] }
  if (!current || current.still || copy.still || !canMove()) return { id: id + 1, layers: [{ ...copy, id: id + 1 }] }
  const now = performance.now()
  return { id: id + 1, layers: [...layers.slice(0, -1).filter(layer => now - layer.left! < WIPE_MS), { ...current, left: now }, { ...copy, id: id + 1, entered: now }] }
}

/**
 * The state of one line of copy whose changes wipe from left to right. It lives in the caller, so
 * it also spans a change of the element around `CopyWipe`. A change during a wipe starts its own at
 * once: every layer keeps its two edges moving at one speed, so layers never overlap or wait.
 */
export function useCopyWipe(copy: WipeCopy | null): CopyWipeState {
  const width = useRef<number>()
  const [stored, setState] = useState<WipeState>(() => advance({ id: 0, layers: [] }, copy))
  let state = stored
  const shown = state.layers.at(-1)
  if (!copy !== !shown || copy && shown && (copy.text !== shown.text || !!copy.decorative !== !!shown.decorative || !!copy.counts !== !!shown.counts || !!copy.still !== !!shown.still)) {
    state = advance(state, copy)
    setState(state)
  }
  useEffect(() => {
    if (state.layers.length < 2) return
    const timeout = window.setTimeout(() => setState(({ id, layers }) => ({ id, layers: layers.slice(-1) })), WIPE_MS + 30)
    return () => window.clearTimeout(timeout)
  }, [state.id])
  return { layers: state.layers, width }
}

/** Moves one edge of an element's visible part, in step with every other edge that began at `start`. */
function moveEdge(element: HTMLElement | null, start: number | undefined, from: string, to: string, fill: FillMode) {
  if (!element || start === undefined) return
  const animation = element.animate([{ clipPath: from }, { clipPath: to }], { duration: WIPE_MS, easing: EASING, fill })
  animation.currentTime = Math.min(performance.now() - start, WIPE_MS)
  return () => animation.cancel()
}

function CopyLayer({ layer, ...props }: { layer: Layer } & HTMLAttributes<HTMLSpanElement>) {
  const outer = useRef<HTMLSpanElement>(null), inner = useRef<HTMLSpanElement>(null)
  useBrowserLayoutEffect(() => moveEdge(outer.current, layer.left, 'inset(0)', 'inset(0 0 0 100%)', 'forwards'), [layer.left])
  useBrowserLayoutEffect(() => moveEdge(inner.current, layer.entered, 'inset(0 100% 0 0)', 'inset(0)', 'none'), [layer.entered])
  const leaving = layer.left !== undefined
  // Copy on its way out is drawn, not text: nothing reads, finds or copies it.
  return <span ref={outer} className="fw-copy-wipe-layer" data-decorative={layer.decorative || undefined} data-leaving={leaving || undefined} aria-hidden={leaving || undefined}>
    {leaving ? <span ref={inner} className="fw-copy-wipe-text" data-text={layer.text} /> : <span {...props} ref={inner} className="fw-copy-wipe-text">{layer.text}</span>}
  </span>
}

/** One line of copy; changes wipe in and the width follows. Other props go to the current copy. */
export function CopyWipe({ wipe, ...props }: { wipe: CopyWipeState } & HTMLAttributes<HTMLSpanElement>) {
  const box = useRef<HTMLSpanElement>(null)
  const resize = useRef<Animation>()
  const { layers, width } = wipe
  const current = layers.at(-1)
  // The width in the last frame, also in the middle of a change, is where the next change starts.
  useBrowserLayoutEffect(() => {
    const observer = new ResizeObserver(() => { width.current = box.current?.getBoundingClientRect().width })
    observer.observe(box.current!)
    return () => observer.disconnect()
  }, [])
  useBrowserLayoutEffect(() => {
    const from = width.current
    resize.current?.cancel()
    const to = box.current!.getBoundingClientRect().width
    if (current?.entered === undefined || from === undefined || Math.abs(from - to) < 1) { width.current = to; return }
    resize.current = box.current!.animate([{ width: `${from}px` }, { width: `${to}px` }], { duration: WIPE_MS, easing: EASING })
  }, [current?.id])
  return <span ref={box} className="fw-copy-wipe" data-copy-wipe={layers.length > 1 ? 'moving' : 'still'}>
    {layers.map(layer => <CopyLayer key={layer.id} layer={layer} {...(layer === current ? props : undefined)} />)}
  </span>
}
