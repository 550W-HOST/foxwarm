import { PointerSensor, type PointerSensorProps } from '@dnd-kit/core'

/**
 * A drag that stays within this distance of the press is a click wherever it ends. A hand that
 * slips while clicking moves less; the middles of two Session rows or tabs are further apart.
 */
const CLICK_SLIP_PX = 16

/** Drag data of something that a click opens. */
type ClickableDragData = { onClick?: () => void; onDoubleClick?: () => void }

/** The latest press on something that can be dragged. */
type Press = {
  /** The pointer never left the pressed row or tab. */
  inside: boolean
  /** The pointer stayed within CLICK_SLIP_PX of the press. */
  near: boolean
  /** It became a drag or was already taken as a click, so the browser's own click and double-click don't count. */
  settled: boolean
  /** The browser counts it as the second press of a double-click. */
  second: boolean
  data: PointerSensorProps['activeNode']['data']
}
let press: Press | null = null

/** The topmost element at a point, not counting the card that follows the pointer. */
export function elementUnderDrag(point: { x: number; y: number }): Element | undefined {
  const card = document.querySelector('[data-session-drag-overlay], [data-workbench-tab-overlay]')?.parentElement
  return document.elementsFromPoint(point.x, point.y).find(element => !card?.contains(element))
}

function clickOf({ data, second }: Press): (() => void) | null {
  const { onClick, onDoubleClick } = (data.current ?? {}) as ClickableDragData
  return onClick ? () => { onClick(); if (second) onDoubleClick?.() } : null
}

function watchPress({ node, data }: PointerSensorProps['activeNode'], { clientX, clientY }: PointerEvent): Press {
  const element = node.current
  const listening = new AbortController()
  const options = { capture: true, signal: listening.signal }
  const current: Press = { inside: true, near: true, settled: false, second: false, data }
  const isOver = ({ clientX: x, clientY: y }: PointerEvent) => !!element?.contains(elementUnderDrag({ x, y }) ?? null)
  const follow = (event: PointerEvent) => {
    if (Math.hypot(event.clientX - clientX, event.clientY - clientY) > CLICK_SLIP_PX) current.near = false
    if (current.inside && !isOver(event)) current.inside = false
  }
  // The browser's own click follows the release at once. After Escape the release itself comes later.
  const release = () => setTimeout(() => listening.abort())
  // The release went to another document or window, so nothing is dropped where the pointer is now.
  const lost = ({ pointerId, pointerType }: PointerEvent) => {
    listening.abort()
    document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId, pointerType }))
  }
  // Captured, so each of these counts before dnd-kit and the pressed control hear of it.
  document.addEventListener('pointermove', event => { if (event.buttons) follow(event); else lost(event) }, options)
  document.addEventListener('pointerup', event => {
    follow(event)
    release()
    // Too short for a drag, but across an edge: the browser's click goes to neither side.
    const click = !current.settled && current.near && !isOver(event) && clickOf(current)
    if (!click) return
    current.settled = true
    click()
  }, options)
  document.addEventListener('pointercancel', release, options)
  document.addEventListener('mousedown', event => { current.second = event.detail === 2 }, options)
  window.addEventListener('pointerdown', event => { if (event.isPrimary) lost(event) }, options)
  for (const type of ['click', 'dblclick']) window.addEventListener(type, event => {
    if (!current.settled) return
    event.preventDefault()
    event.stopPropagation()
  }, options)
  return current
}

/** dnd-kit's pointer sensor, which also follows each press: whether it is a click, and whether its release got lost. */
export class PressSensor extends PointerSensor {
  constructor(props: PointerSensorProps) {
    const current = press = watchPress(props.activeNode, props.event as PointerEvent)
    super({ ...props, onStart: coordinates => { current.settled = true; props.onStart(coordinates) } })
  }
}

/**
 * For the end of a drag: what to do instead when it was a click whose pointer slipped, else null.
 * A cancelled drag never is one.
 */
export function slippedClick(): (() => void) | null {
  return press && (press.near || press.inside) ? clickOf(press) : null
}
