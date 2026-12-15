// Geometry and packet animation for System › Overview. Wires are cubic curves between anchor
// elements. Anchors are measured only when the stage's structure or size changes, and a wire is
// flattened only when its ends move, so a packet's position is a binary search rather than a path
// measurement per frame. The engine asks for animation frames only while packets or marks are on
// screen; an idle stage costs nothing.
import type { AnchorRef, FlightSpec, MarkSpec, WireSpec, WireTone } from './overview'

export type OverviewLayoutMode = 'wide' | 'stacked'
export type AnchorBox = { x: number; y: number; w: number; h: number }
export type AnchorPoint = { x: number; y: number; nx: number; ny: number }
type Flat = { xs: Float64Array; ys: Float64Array; len: Float64Array; total: number }
export type WireGeometry = { spec: WireSpec; d: string; flat: Flat; ends: string }
export type OverviewGeometry = { anchors: Map<string, AnchorBox>; wires: Map<string, WireGeometry>; mode: OverviewLayoutMode; key: string }

const STEPS = 48
const OUTSIDE = /^(api|node|mcp)(:|s$)|^(apis|nodes|mcps)$/

/** Boxes of every `[data-ov-anchor]` element, relative to the stage. */
export function measureAnchors(stage: HTMLElement): Map<string, AnchorBox> {
  const origin = stage.getBoundingClientRect()
  const anchors = new Map<string, AnchorBox>()
  for (const element of stage.querySelectorAll<HTMLElement>('[data-ov-anchor]')) {
    const key = element.dataset.ovAnchor
    if (!key || anchors.has(key)) continue
    const rect = element.getBoundingClientRect()
    if (!rect.width && !rect.height) continue
    anchors.set(key, { x: rect.left - origin.left, y: rect.top - origin.top, w: rect.width, h: rect.height })
  }
  return anchors
}

export function resolveAnchor(anchors: Map<string, AnchorBox>, ref: AnchorRef, mode: OverviewLayoutMode): AnchorPoint | null {
  for (const key of ref.keys) {
    const box = anchors.get(key)
    if (!box) continue
    // Under Main, the outside column is reached from above.
    const side = mode === 'stacked' && ref.side === 'l' && OUTSIDE.test(key) ? 't' : ref.side
    const f = ref.frac ?? 0.5
    switch (side) {
      case 'r': return { x: box.x + box.w, y: box.y + box.h * f, nx: 1, ny: 0 }
      case 'l': return { x: box.x, y: box.y + box.h * f, nx: -1, ny: 0 }
      case 't': return { x: box.x + box.w * f, y: box.y, nx: 0, ny: -1 }
      case 'b': return { x: box.x + box.w * f, y: box.y + box.h, nx: 0, ny: 1 }
    }
  }
  return null
}

function flatten(p: number[]): Flat {
  const xs = new Float64Array(STEPS + 1), ys = new Float64Array(STEPS + 1), len = new Float64Array(STEPS + 1)
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS, u = 1 - t
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t
    xs[i] = a * p[0] + b * p[2] + c * p[4] + d * p[6]
    ys[i] = a * p[1] + b * p[3] + c * p[5] + d * p[7]
    len[i] = i ? len[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) : 0
  }
  return { xs, ys, len, total: len[STEPS] }
}

export function curve(a: AnchorPoint, b: AnchorPoint, arc?: number): { d: string; flat: Flat } {
  const dx = b.x - a.x, dy = b.y - a.y
  const reach = (n: AnchorPoint) => n.nx ? Math.max(24, Math.abs(dx) / 2) : Math.max(24, Math.abs(dy) / 2)
  let c1 = [a.x + a.nx * reach(a), a.y + a.ny * reach(a)]
  let c2 = [b.x + b.nx * reach(b), b.y + b.ny * reach(b)]
  if (arc) { c1 = [a.x + arc, a.y]; c2 = [b.x + arc, b.y] }
  const p = [a.x, a.y, c1[0], c1[1], c2[0], c2[1], b.x, b.y]
  const f = (value: number) => value.toFixed(1)
  return { d: `M${f(p[0])} ${f(p[1])}C${f(p[2])} ${f(p[3])} ${f(p[4])} ${f(p[5])} ${f(p[6])} ${f(p[7])}`, flat: flatten(p) }
}

/**
 * Lays out every wire whose two ends are among the measured anchors, reusing the flattened
 * curve of a wire from `previous` whose ends did not move. `key` changes when a wire appears,
 * changes state or moves, or when the anchors were measured again (`measurement`).
 */
export function layoutWires(anchors: Map<string, AnchorBox>, specs: WireSpec[], mode: OverviewLayoutMode, previous?: OverviewGeometry | null, measurement = 0): OverviewGeometry {
  const wires = new Map<string, WireGeometry>()
  const parts: string[] = [mode, String(measurement)]
  for (const spec of specs) {
    const from = resolveAnchor(anchors, spec.from, mode), to = resolveAnchor(anchors, spec.to, mode)
    if (!from || !to || (Math.abs(from.x - to.x) < 1 && Math.abs(from.y - to.y) < 1)) continue
    const ends = [from.x, from.y, from.nx, from.ny, to.x, to.y, to.nx, to.ny, spec.arc || 0].map(value => value.toFixed(1)).join(',')
    const prior = previous?.wires.get(spec.id)
    const shape = prior && prior.ends === ends ? prior : curve(from, to, spec.arc)
    wires.set(spec.id, { spec, d: shape.d, flat: shape.flat, ends })
    parts.push(spec.id, spec.state, spec.tone || '', ends)
  }
  return { anchors, wires, mode, key: parts.join('|') }
}

function pointOn(flat: Flat, distance: number): { x: number; y: number } {
  const s = Math.max(0, Math.min(flat.total, distance))
  let lo = 0, hi = STEPS
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (flat.len[mid] <= s) lo = mid; else hi = mid }
  const span = flat.len[hi] - flat.len[lo]
  const f = span > 0 ? (s - flat.len[lo]) / span : 0
  return { x: flat.xs[lo] + (flat.xs[hi] - flat.xs[lo]) * f, y: flat.ys[lo] + (flat.ys[hi] - flat.ys[lo]) * f }
}

const SVG = 'http://www.w3.org/2000/svg'
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>, parent?: Element): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG, tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value))
  parent?.appendChild(element)
  return element
}

type Flight = { spec: FlightSpec; start: number; end: number; group?: SVGGElement; core?: SVGCircleElement; glow?: SVGCircleElement }
type Mark = { spec: MarkSpec; start: number; end: number; element?: SVGGElement }

/** At most this many packets fly at once; more only light their wires. */
export const MAX_FLIGHTS = 14

export class OverviewFlowEngine {
  private geometry: OverviewGeometry | null = null
  private flights: Flight[] = []
  private marks: Mark[] = []
  private landings = new Map<string, number>()
  private frame = 0
  private readonly now: () => number
  private readonly request: (callback: FrameRequestCallback) => number
  private readonly cancel: (handle: number) => void

  constructor(private readonly sky: SVGGElement, options: { now?: () => number; request?: (callback: FrameRequestCallback) => number; cancel?: (handle: number) => void } = {}) {
    this.now = options.now || (() => performance.now())
    this.request = options.request || (callback => requestAnimationFrame(callback))
    this.cancel = options.cancel || (handle => cancelAnimationFrame(handle))
  }

  setGeometry(geometry: OverviewGeometry): void {
    this.geometry = geometry
  }

  /** Starts one delta's packets and marks. With reduced motion nothing flies; marks still show. */
  play(flights: FlightSpec[], marks: MarkSpec[], reducedMotion: boolean): void {
    const now = this.now()
    if (!reducedMotion) for (const spec of flights) {
      if (this.flights.length >= MAX_FLIGHTS) break
      if (!spec.legs.every(leg => this.geometry?.wires.has(leg.wire))) continue
      const start = Math.max(now + (spec.delay || 0), spec.after ? this.landings.get(spec.after) || 0 : 0)
      const end = start + spec.duration
      if (spec.key) this.landings.set(spec.key, end)
      this.flights.push({ spec, start, end })
    }
    for (const spec of marks) {
      const start = now + (spec.delay || 0)
      this.marks.push({ spec, start, end: start + spec.duration })
    }
    this.schedule()
  }

  /** Drops everything in the air, as after a fresh snapshot. */
  clear(): void {
    for (const flight of this.flights) flight.group?.remove()
    for (const mark of this.marks) mark.element?.remove()
    this.flights = []; this.marks = []; this.landings.clear()
    if (this.frame) { this.cancel(this.frame); this.frame = 0 }
  }

  dispose(): void { this.clear(); this.geometry = null }

  get busy(): boolean { return this.flights.length > 0 || this.marks.length > 0 }

  private schedule(): void {
    if (!this.frame && this.busy) this.frame = this.request(() => { this.frame = 0; this.tick() })
  }

  private tick(): void {
    const now = this.now()
    const wires = this.geometry?.wires
    this.flights = this.flights.filter(flight => {
      if (now >= flight.end || !wires) { flight.group?.remove(); return false }
      if (now < flight.start) return true
      const legs = flight.spec.legs.map(leg => ({ leg, geometry: wires.get(leg.wire) }))
      if (legs.some(item => !item.geometry)) { flight.group?.remove(); return false }
      const total = legs.reduce((sum, item) => sum + item.geometry!.flat.total, 0)
      const linear = (now - flight.start) / (flight.end - flight.start)
      let distance = ((1 - Math.cos(Math.PI * linear)) / 2) * total
      let point = { x: 0, y: 0 }
      for (const [index, item] of legs.entries()) {
        const flat = item.geometry!.flat
        if (distance <= flat.total || index === legs.length - 1) { point = pointOn(flat, item.leg.reverse ? flat.total - distance : distance); break }
        distance -= flat.total
      }
      if (!flight.group) {
        flight.group = svg('g', { class: `ov-packet ov-tone-${flight.spec.tone}${flight.spec.ring ? ' ov-ring' : ''}` }, this.sky)
        flight.glow = svg('circle', { r: 9, class: 'ov-packet-glow' }, flight.group)
        flight.core = svg('circle', { r: flight.spec.ring ? 4.4 : 4.8, class: 'ov-packet-core' }, flight.group)
      }
      for (const circle of [flight.glow!, flight.core!]) { circle.setAttribute('cx', point.x.toFixed(1)); circle.setAttribute('cy', point.y.toFixed(1)) }
      return true
    })
    for (const [key, end] of this.landings) if (end < now) this.landings.delete(key)
    this.marks = this.marks.filter(mark => {
      if (now >= mark.end) { mark.element?.remove(); return false }
      if (now >= mark.start && !mark.element) mark.element = this.drawMark(mark.spec) || undefined
      return true
    })
    this.schedule()
  }

  private drawMark(spec: MarkSpec): SVGGElement | null {
    const point = this.geometry && resolveAnchor(this.geometry.anchors, spec.anchor, this.geometry.mode)
    if (!point) return null
    return drawMark(this.sky, spec, point)
  }
}

/** One mark (✓, ✕, ?, or a status code) at an anchor point; also used for standing marks. */
export function drawMark(parent: Element, spec: Pick<MarkSpec, 'mark' | 'text' | 'dx' | 'dy'>, point: { x: number; y: number }): SVGGElement {
  const x = point.x + (spec.dx || 0), y = point.y + (spec.dy ?? -16)
  const group = svg('g', { class: `ov-mark ov-mark-${spec.mark}`, transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` }, parent)
  if (spec.mark === 'code') {
    const label = (spec.text || '!').slice(0, 6)
    const width = 10 + label.length * 6.4
    svg('rect', { x: -width / 2, y: -8, width, height: 16, rx: 8 }, group)
    svg('text', { y: 3.5 }, group).textContent = label
    return group
  }
  svg('circle', { r: 8 }, group)
  if (spec.mark === 'deny') svg('path', { d: 'M-3.2 -3.2L3.2 3.2M3.2 -3.2L-3.2 3.2' }, group)
  else if (spec.mark === 'ok') svg('path', { d: 'M-3.6 0.2L-1 2.8L3.8 -2.6' }, group)
  else svg('text', { y: 3.5 }, group).textContent = '?'
  return group
}

export const WIRE_TONES: readonly WireTone[] = ['model', 'tool', 'ask', 'err', 'input', 'msg']
