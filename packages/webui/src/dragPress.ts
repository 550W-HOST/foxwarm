import { PointerSensor, type Active, type PointerSensorProps } from '@dnd-kit/core'

/**
 * A drag that stays within this distance of the press is a click wherever it ends. A hand that
 * slips while clicking moves less; the middles of two Session rows or tabs are further apart.
 */
const CLICK_SLIP_PX = 16

/** The press that a drag came from, until the next press. */
type Press = {
  /** The pointer never left the pressed row or tab. */
  inside: boolean
  /** The pointer stayed within CLICK_SLIP_PX of the press. */
  near: boolean
  /** It became a drag, so the browser's own click and double-click don't count. */
  dragged: boolean
  /** The browser counts it as the second press of a double-click. */
  second: boolean
  stop: () => void
}
let press: Press | null = null

/** The topmost element at a point, not counting the card that follows the pointer. */
export function elementUnderDrag(point: { x: number; y: number }): Element | undefined {
  const card = document.querySelector('[data-session-drag-overlay], [data-workbench-tab-overlay]')?.parentElement
  return document.elementsFromPoint(point.x, point.y).find(element => !card?.contains(element))
}

function watchPress(element: HTMLElement | null, { clientX, clientY }: PointerEvent): Press {
  press?.stop()
  const listening = new AbortController()
  const options = { capture: true, signal: listening.signal }
  const current: Press = { inside: true, near: true, dragged: false, second: false, stop: () => listening.abort() }
  // Captured, so a move or the release counts before dnd-kit hears of it.
  const follow = ({ clientX: x, clientY: y }: PointerEvent) => {
    if (Math.hypot(x - clientX, y - clientY) > CLICK_SLIP_PX) current.near = false
    if (current.inside && !element?.contains(elementUnderDrag({ x, y }) ?? null)) current.inside = false
  }
  // The browser's own click follows the release at once. After Escape the release itself comes later.
  const release = () => setTimeout(current.stop)
  document.addEventListener('pointermove', follow, options)
  document.addEventListener('pointerup', event => { follow(event); release() }, options)
  document.addEventListener('pointercancel', release, options)
  document.addEventListener('mousedown', event => { current.second = event.detail === 2 }, options)
  for (const type of ['click', 'dblclick']) window.addEventListener(type, event => {
    if (!current.dragged) return
    event.preventDefault()
    event.stopPropagation()
  }, options)
  return current
}

/** dnd-kit's pointer sensor, which also follows each press to tell a click whose pointer slipped from a drag. */
export class PressSensor extends PointerSensor {
  constructor(props: PointerSensorProps) {
    const current = press = watchPress(props.activeNode.node.current, props.event as PointerEvent)
    super({ ...props, onStart: coordinates => { current.dragged = true; props.onStart(coordinates) } })
  }
}

/** Drag data of something that a click opens. */
type ClickableDragData = { onClick?: () => void; onDoubleClick?: () => void }

/**
 * For the end of a drag: what to do instead when it was a click whose pointer slipped, else null.
 * A cancelled drag never is one.
 */
export function slippedClick(active: Active): (() => void) | null {
  const { onClick, onDoubleClick } = (active.data.current ?? {}) as ClickableDragData
  if (!onClick || !press || !(press.near || press.inside)) return null
  const { second } = press
  return () => { onClick(); if (second) onDoubleClick?.() }
}
