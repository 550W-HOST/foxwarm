/**
 * The WebUI's own tooltips ([D-webui-tooltips]). A control asks for one with `data-tooltip`; one
 * set of document listeners shows a single bubble, which exists only while it is visible.
 *
 * - `data-tooltip` alone shows the control's `aria-label`; `data-tooltip="…"` shows that text.
 * - `tooltip()` builds the attributes for a tooltip with a second line or a shortcut.
 * - `data-tooltip-side` on the control or an ancestor sets the preferred side (default `top`).
 *
 * The bubble is hidden from assistive technology: names stay on the controls, and `tooltip()`
 * exposes the second line and the shortcut there too.
 */
type Side = 'top' | 'right' | 'bottom' | 'left'

const OPPOSITE: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }
const GAP = 6
const MARGIN = 4
const NAVIGATION_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])
const ARIA_KEYS: Record<string, string> = { Ctrl: 'Control', Cmd: 'Meta', Option: 'Alt' }

/**
 * Attributes for a tooltip with more than a name, for assistive technology too. Without `name` it
 * shows the `aria-label`; `detail` is a second line, such as what a view shows or why the control
 * is disabled, and stands alone on a control with a visible label; `keys` is a shortcut label
 * (`Ctrl+B`). `describe` marks a `name` that says more than the accessible name.
 */
export function tooltip({ name, detail, keys, describe }: { name?: string; detail?: string; keys?: string; describe?: boolean }) {
  return {
    'data-tooltip': name ?? true,
    'data-tooltip-detail': detail || undefined,
    'aria-description': detail || (describe ? name : undefined),
    'data-tooltip-keys': keys || undefined,
    'aria-keyshortcuts': keys?.split('+').map(key => ARIA_KEYS[key] ?? key).join('+') || undefined,
  }
}

type Content = { name: string; detail?: string; keys?: string }

function contentOf(target: HTMLElement): Content | null {
  // Its own menu or popover is open.
  if (target.getAttribute('aria-expanded') === 'true' && target.hasAttribute('aria-haspopup')) return null
  const { tooltip: text, tooltipDetail: detail, tooltipKeys: keys } = target.dataset
  const own = text && text !== 'true' ? text.trim() : ''
  const name = own || target.getAttribute('aria-label')?.trim()
  const visible = target.innerText.trim()
  // A visible label isn't repeated; one hidden in narrow layouts counts only while it shows.
  if (!keys && visible && (visible === name || !own && detail)) return detail ? { name: detail } : null
  if (!name) return null
  return { name, detail, keys }
}

function render(bubble: HTMLElement, { name, detail, keys }: Content) {
  const line = document.createElement('div')
  line.className = 'fw-tooltip-name'
  line.append(Object.assign(document.createElement('span'), { textContent: name }))
  if (keys) {
    const group = document.createElement('span')
    group.className = 'fw-tooltip-keys'
    group.append(...keys.split('+').map(key => Object.assign(document.createElement('kbd'), { textContent: key })))
    line.append(group)
  }
  bubble.replaceChildren(line)
  if (detail) bubble.append(Object.assign(document.createElement('div'), { className: 'fw-tooltip-detail', textContent: detail }))
}

function place(bubble: HTMLElement, target: HTMLElement) {
  const box = target.getBoundingClientRect()
  const { width, height } = bubble.getBoundingClientRect()
  const { clientWidth, clientHeight } = document.documentElement
  const preferred = (target.closest<HTMLElement>('[data-tooltip-side]')?.dataset.tooltipSide ?? 'top') as Side
  const room: Record<Side, number> = {
    top: box.top - height, bottom: clientHeight - box.bottom - height,
    left: box.left - width, right: clientWidth - box.right - width,
  }
  const sides: Side[] = [preferred, OPPOSITE[preferred], 'top', 'bottom', 'right', 'left']
  const side = sides.find(candidate => room[candidate] >= GAP + MARGIN) ?? preferred
  const left = side === 'left' ? box.left - GAP - width : side === 'right' ? box.right + GAP : box.left + (box.width - width) / 2
  const top = side === 'top' ? box.top - GAP - height : side === 'bottom' ? box.bottom + GAP : box.top + (box.height - height) / 2
  const clamp = (value: number, max: number) => Math.round(Math.max(MARGIN, Math.min(value, max - MARGIN)))
  bubble.dataset.side = side
  bubble.style.left = `${clamp(left, clientWidth - width)}px`
  bubble.style.top = `${clamp(top, clientHeight - height)}px`
}

export function installTooltips(): void {
  const bubble = document.createElement('div')
  bubble.className = 'fw-popover fw-tooltip'
  bubble.dataset.tooltipBubble = ''
  bubble.setAttribute('aria-hidden', 'true')
  // The top layer, so that neither a pane nor an open modal dialog clips or covers it.
  bubble.setAttribute('popover', 'manual')

  let shown: HTMLElement | null = null
  let hovered: HTMLElement | null = null
  // Pressed or dismissed with Escape: it stays away until the pointer leaves the control.
  let dismissed = false
  let pointer = ''
  let navigating = false
  let focusFrame = 0

  const hide = () => {
    cancelAnimationFrame(focusFrame)
    if (!shown) return
    shown = null
    resized.disconnect()
    changed.disconnect()
    bubble.remove()
  }
  const update = () => {
    if (!shown) return
    const content = contentOf(shown)
    if (!content) return hide()
    render(bubble, content)
    place(bubble, shown)
  }
  // A removed or undisplayed control reports an empty size.
  const resized = new ResizeObserver(() => { if (!shown?.getClientRects().length) hide() })
  const changed = new MutationObserver(update)
  const show = (target: HTMLElement) => {
    hide()
    if (!contentOf(target)) return
    // Without its own title the browser would also show that of a row or tab around it.
    if (!target.hasAttribute('title') && target.closest('[title]')) target.title = ''
    shown = target
    document.body.append(bubble)
    bubble.showPopover?.()
    update()
    resized.observe(target)
    changed.observe(target, { attributeFilter: ['aria-label', 'aria-expanded', 'data-tooltip', 'data-tooltip-detail', 'data-tooltip-keys'] })
  }
  const tipOf = (node: EventTarget | null) => node instanceof Element ? node.closest<HTMLElement>('[data-tooltip]') : null

  const onPointer = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    // Content that moves under a resting pointer also reports it; only a moving pointer opens one.
    const position = `${event.clientX},${event.clientY}`
    const moved = position !== pointer
    pointer = position
    const target = tipOf(event.target)
    if (target !== hovered) {
      hovered = target
      dismissed = false
      hide()
    }
    if (target && target !== shown && moved && !dismissed && !event.buttons) show(target)
  }
  const dismiss = () => {
    dismissed = true
    hide()
  }

  document.addEventListener('pointerover', onPointer, { capture: true, passive: true })
  document.addEventListener('pointermove', onPointer, { capture: true, passive: true })
  document.documentElement.addEventListener('pointerleave', () => { hovered = null; hide() })
  window.addEventListener('pointerdown', () => { navigating = false; dismiss() }, true)
  window.addEventListener('keydown', event => {
    navigating = NAVIGATION_KEYS.has(event.key)
    if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') dismiss()
  }, true)
  document.addEventListener('focusin', event => {
    const target = tipOf(event.target)
    // Focus returned to a button after its menu or dialog closes isn't a move to it.
    if (!navigating || !target || target !== event.target || !target.matches(':focus-visible')) return
    // After the scroll that brings the control into view, which would hide it.
    cancelAnimationFrame(focusFrame)
    focusFrame = requestAnimationFrame(() => { if (document.activeElement === target) show(target) })
  })
  document.addEventListener('focusout', event => { if (event.target === shown && shown !== hovered) hide() })
  document.addEventListener('scroll', event => {
    if (shown && event.target instanceof Node && event.target.contains(shown)) hide()
  }, { capture: true, passive: true })
  window.addEventListener('resize', update)
  window.addEventListener('blur', hide)
}
