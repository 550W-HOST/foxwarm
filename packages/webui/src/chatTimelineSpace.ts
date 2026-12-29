// The origin of the mounted rows can move in either direction. Keep the browser's
// scroll position in a larger, local coordinate system, independent of page keys.
const RESERVE = 128_000

export class ChatTimelineSpace {
  top = 0
  private content?: HTMLElement
  private frame = 0
  private opened = false
  private earlier = false
  private later = false
  private floor = 0
  private header: HTMLElement | null = null
  private footer: HTMLElement | null = null
  private newer: HTMLElement | null = null

  // Before React removes rows, keep the old range available. Otherwise WebKit
  // can clamp to an intermediate end before the new rows have been measured.
  hold() {
    const content = this.content
    if (!content) return
    this.floor = content.getBoundingClientRect().height
    content.style.minHeight = `${this.floor}px`
    // WebKit may clamp against the previous floor during row removal if
    // this change and the removal are left to the same layout pass.
    void content.offsetHeight
  }

  get needsFirstReserve() { return this.earlier && this.top >= 0 && this.top < 1 }

  layout(content: HTMLElement, earlier: boolean, later: boolean, positioning: boolean, mounted: number) {
    this.content = content
    this.earlier = earlier
    this.later = later
    this.header = content.querySelector('[data-continuous-history], [data-local-history]')
    this.footer = content.querySelector('[data-chat-composer-spacer]')
    this.newer = content.querySelector('[data-load-newer]')
    // Only the opening layout may choose an origin immediately. A short
    // conversation that outgrows its first window uses idle calibration.
    if (mounted && !this.opened) {
      if (positioning && earlier) this.setTop(RESERVE)
      this.opened = true
    }
    if (positioning && !this.needsFirstReserve) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
      this.placeHeader(0)
    }
    if (positioning || !later) {
      this.floor = 0
      content.style.minHeight = ''
    }
  }

  private placeHeader(distance: number) {
    if (!this.header) return
    if (this.header.hasAttribute('data-local-history')) this.header.hidden = distance > -32
    this.header.style.transform = distance < 0 ? `translateY(${distance}px)` : ''
  }

  private setTop(value: number) {
    const content = this.content!
    this.top = value
    content.style.paddingTop = value > 0 ? `${value}px` : ''
    // A single very tall page can exceed the remaining budget. Allow the page
    // to extend above the origin until the next stationary boundary adjustment.
    content.style.marginTop = value < 0 ? `${value}px` : ''
  }

  absorb(delta: number) {
    if (this.content && delta) this.setTop(this.top - delta)
  }

  // The unused part of the height floor stands for rows recycled below.
  after() {
    if (!this.later || !this.floor || !this.footer) return 0
    return Math.max(0, this.content!.getBoundingClientRect().bottom - this.footer.getBoundingClientRect().bottom)
  }

  private moveOrigin(next: number) {
    if (this.floor) {
      this.floor += next - this.top
      this.content!.style.minHeight = `${this.floor}px`
    }
    this.setTop(next)
  }

  check(scroller: HTMLElement, moving: () => boolean, rebase: () => void) {
    if (!this.content || !scroller.clientHeight) return
    // Once the first row is known, consume only the unused prefix crossed by
    // momentum. The row stays at the edge and reversing moves it immediately.
    const crossed = Math.floor(this.top - Math.max(0, scroller.scrollTop))
    if (!this.earlier && crossed > 0) {
      this.moveOrigin(this.top - crossed)
      rebase()
    }
    const distance = scroller.scrollTop - this.top
    // Bring the existing loading/retry actions into view even when a fast
    // gesture has overtaken the response. They stay in reading order.
    this.placeHeader(distance)
    const pastEnd = this.after() - (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)
    if (this.newer) this.newer.style.transform = pastEnd > 0 ? `translateY(${pastEnd}px)` : ''
    const needsOrigin = this.earlier ? this.top < RESERVE / 4 : this.top < 0 || this.top >= 1 && distance < scroller.clientHeight
    const outside = distance < -scroller.clientHeight || pastEnd > scroller.clientHeight
    if ((!needsOrigin && !outside) || this.frame) return
    let idleFrames = 0
    let lastTop = scroller.scrollTop
    const settle = () => {
      this.frame = 0
      // A long task can exhaust the idle deadline before the next native
      // scroll is dispatched. Let the delayed frame and the next complete
      // frame deliver queued input before accepting the apparent stop.
      idleFrames = moving() || lastTop !== scroller.scrollTop ? 0 : idleFrames + 1
      lastTop = scroller.scrollTop
      if (idleFrames < 3) {
        this.frame = requestAnimationFrame(settle)
        return
      }
      const offset = scroller.scrollTop - this.top
      // The browser can round scrollTop to whole pixels. Translate the
      // origin by whole pixels too, keeping fractional layout in the spacer.
      const fraction = this.top - Math.floor(this.top)
      let next = this.top
      if (this.earlier && next < RESERVE / 4) next = RESERVE + fraction
      if (!this.earlier && (next < 0 || offset < scroller.clientHeight)) next = fraction
      const upper = offset < -scroller.clientHeight ? 0 : offset
      const lower = scroller.scrollHeight - this.top - this.after() - scroller.clientHeight
      const target = Math.max(0, next + Math.min(upper, Math.max(0, lower)))
      if (next !== this.top) this.moveOrigin(next)
      // Boundary calibration is the only passive scroll write, after motion.
      if (Math.abs(scroller.scrollTop - target) >= 1) scroller.scrollTop = target
      rebase()
    }
    this.frame = requestAnimationFrame(settle)
  }

  dispose() {
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.placeHeader(0)
    if (this.newer) this.newer.style.transform = ''
    if (this.content) {
      this.setTop(0)
      this.content.style.minHeight = ''
    }
    this.opened = false
    this.content = undefined
  }
}
