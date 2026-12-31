import { useEffect, useMemo, useRef, useState } from 'react'
import { compile } from 'vega-lite'
import { View, ascending, parse } from 'vega'
// @ts-expect-error Exported by vega, missing from its type declarations.
import { textMetrics } from 'vega'
import { expressionInterpreter } from 'vega-interpreter'
import { validateChartDocument } from '../../../shared/src/artifacts/chart'
import type { StoredArtifact } from '../../../shared/src/artifacts/types'
import { useI18n } from '../i18n/react'
// Keep category hues distinct even when the theme accent matches a series color.
// The first eight also differ in lightness, so they stay apart with red-green color blindness.
const categories = {
  light: [
    '#467ec7', '#be5e17', '#a9406a', '#63479d', '#339f8b', '#893c24', '#4a8937', '#b48e1c', '#319ec5', '#73798a',
    '#223f79', '#ed9da0', '#086358', '#803661', '#b89be1', '#875c03', '#96ba55', '#d84237', '#126878', '#454555',
  ],
  dark: [
    '#8cc1ff', '#ce8541', '#fc8db7', '#9982d5', '#0da992', '#b86550', '#8dc96f', '#fce16f', '#60cce9', '#a4adbf',
    '#5170c9', '#ffbea6', '#218b79', '#ba508e', '#e0c5fa', '#b18c35', '#cee98a', '#f65b51', '#308aa9', '#d9dce6',
  ],
}

const LEGEND_CHANNELS = ['color', 'shape', 'size', 'opacity']
const PADDING = 5, COLUMN_GAP = 10
type LegendFit = { bottom: boolean; entries?: { columns: number; labelLimit: number; titleLimit: number }; padding?: { top: number; bottom: number } }

// Fix nominal domains to the full snapshot, in Vega's own order, so Latest changes neither
// colors nor shapes. Legends list only the visible series; matching domains keep them merged.
function stabilizeSeries(spec: any, rows: Record<string, any>[], visible: Record<string, any>[]) {
  const units: any[] = spec.layer || [spec]
  const defs = units.flatMap(unit => LEGEND_CHANNELS.flatMap(channel => {
    const shared = spec.encoding?.[channel], own = unit.encoding?.[channel] ?? shared
    return own?.field ? [{ unit, channel, def: { ...shared, ...own } }] : []
  }))
  const nominal = (d: any) => (d.type ? d.type === 'nominal' : !d.scale?.type) && !d.aggregate && !d.bin && !d.timeUnit
  // A field shown as ordinal elsewhere keeps its data-driven domain, so its legends still merge.
  const mixed = new Set(defs.filter(d => !nominal(d.def)).map(d => d.def.field))
  const sources: string[] = []
  for (const channel of LEGEND_CHANNELS) {
    const group = defs.filter(d => d.channel === channel)
    if (group.some(({ def }) => mixed.has(def.field) || def.scale === null || def.scale?.domain)) continue
    const fields = [...new Set(group.map(d => d.def.field))]
    const sort = group[0]?.def.sort
    const series = (data: Record<string, any>[]) => new Set(fields.flatMap(field => data.map(row => row[field] ?? null)))
    const domain = [...series(rows)]
    if (sort !== null) domain.sort((a, b) => ascending(a, b) * (sort === 'descending' ? -1 : 1))
    const shown = series(visible), values = domain.filter(value => shown.has(value))
    // Vega-Lite merges legends whose domains are equal. Repeating a value, which scales ignore,
    // keeps different fields with the same categories apart.
    const source = fields.join()
    if (!sources.includes(source)) sources.push(source)
    domain.push(...Array(sources.indexOf(source)).fill(domain[0]))
    for (const { unit, def } of group) {
      const legend = def.legend === null ? null : { ...def.legend, values }
      unit.encoding = { ...unit.encoding, [channel]: { ...def, scale: { ...def.scale, domain }, legend } }
    }
  }
  // The domain holds missing values as null.
  const fields = [...new Set(defs.map(d => d.def.field))].filter(field => !mixed.has(field))
  return visible.map(row => fields.some(field => row[field] === undefined)
    ? { ...Object.fromEntries(fields.map(field => [field, null])), ...row } : row)
}

// Vega clips legends that overrun a fitted chart. Measure the drawn legends and return a layout
// that shows them in full, or undefined when they already fit.
function fitLegends(view: View, svgHeight: number, width: number, pinned: boolean, fit: LegendFit): LegendFit | undefined {
  const root = (view.scenegraph() as any).root
  const legends: any[] = root.items[0].items.filter((mark: any) => mark.role === 'legend').map((mark: any) => mark.items[0])
  if (!legends.length) return
  const [x, y] = view.origin(), { left, top, right } = view.padding() as { left: number; top: number; right: number }
  const below = Math.ceil(Math.max(0, ...legends.map(l => top + y + l.bounds.y2 - svgHeight)))
  const above = Math.ceil(Math.max(0, ...legends.map(l => -(top + y + l.bounds.y1))))
  if (!pinned && !fit.entries) {
    const labels: any[] = []
    const collect = (mark: any) => {
      if (mark.role === 'legend-label') labels.push(...mark.items)
      else mark.items?.forEach((item: any) => item.items?.forEach(collect))
    }
    legends.filter(l => l.datum.type === 'symbol').forEach(l => l.items.forEach(collect))
    const widths = labels.map(label => textMetrics.width({ ...label, limit: 0 }, label.text))
    const available = Math.floor(width - left - x - right)
    const truncated = labels.some((label, i) => label.limit && widths[i] >= label.limit)
    const wide = legends.some(l => ['top', 'bottom'].includes(l.orient) && l.bounds.x2 > available)
    if (below || truncated || wide || fit.bottom && labels.length > 8) {
      const start = Math.max(0, ...labels.map(label => label.x))
      const entry = Math.ceil(start + Math.max(0, ...widths)) + 1
      const columns = Math.max(1, Math.floor((available + COLUMN_GAP) / (entry + COLUMN_GAP)))
      return { bottom: true, entries: { columns, labelLimit: Math.max(48, available - Math.ceil(start)), titleLimit: available } }
    }
  }
  if (!fit.padding && (below || above)) return { ...fit, padding: { top: above && above + PADDING, bottom: below && below + PADDING } }
}

export default function ChartRenderer({ artifact }: { artifact: StoredArtifact }) {
  const { t } = useI18n()
  const doc = useMemo(() => validateChartDocument(artifact.document), [artifact.document])
  const [windowSize, setWindowSize] = useState(doc.controls?.smoothing?.window || 20)
  const [recent, setRecent] = useState(true), [hidden, setHidden] = useState<string[]>([])
  const [failed, setFailed] = useState(false), [tip, setTip] = useState('')
  const el = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0), [theme, setTheme] = useState(0)
  const dark = document.documentElement.classList.contains('dark')
  const category = dark ? categories.dark : categories.light
  // Assign before filtering: a layer keeps its swatch when a sibling is hidden.
  const layers = useMemo(() => doc.spec.layer?.map((layer: any, i: number) => {
    if (!layer.name || layer.mark?.color || layer.encoding?.color || doc.spec.encoding?.color) return layer
    const mark = typeof layer.mark === 'string' ? { type: layer.mark } : layer.mark
    return { ...layer, mark: { ...mark, color: category[i] } }
  }), [doc, category])
  const rows = useMemo(() => {
    const s = doc.controls?.smoothing
    if (!s) return doc.data
    let sum = 0, n = 0
    return doc.data.map((row, i) => {
      const value = row[s.field]; if (typeof value === 'number') { sum += value; n++ }
      if (i >= windowSize) { const old = doc.data[i - windowSize][s.field]; if (typeof old === 'number') { sum -= old; n-- } }
      return { ...row, [s.as]: n ? sum / n : null }
    })
  }, [doc, windowSize])
  useEffect(() => {
    if (!el.current) return
    const resize = new ResizeObserver(([entry]) => {
      const available = Math.floor(entry.contentRect.width)
      if (available > 0) setWidth(available)
    })
    resize.observe(el.current)
    const observer = new MutationObserver(() => setTheme(n => n + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    return () => { resize.disconnect(); observer.disconnect() }
  }, [])
  useEffect(() => {
    if (!el.current || !width) return
    const host = el.current
    let view: View | undefined, disposed = false
    const fail = () => { if (!disposed) { host.replaceChildren(); setFailed(true) } }
    setFailed(false); setTip('')
    try {
      const style = getComputedStyle(host)
      const color = style.color, accent = style.getPropertyValue('--foxwarm-color-accent').trim() || '#8873e6'
      // Bottom legends start after the y-axis labels. Reserve more room for pinned side legends.
      const channels = [doc.spec, ...(layers || [])].flatMap(s => Object.values(s.encoding || {}))
      const side = channels.some((c: any) => c.legend?.orient && !['top', 'bottom'].includes(c.legend.orient))
      const labelLimit = Math.max(40, Math.min(220, Math.floor(width / 2), width - (side ? 190 : 150)))
      const legendWidth = Math.max(64, width - labelLimit - 32)
      const columns = width >= 480 && !side ? 2 : 1
      const visible = recent && doc.controls?.recent ? rows.slice(-doc.controls.recent) : rows
      const chartSpec = ({ bottom, entries, padding }: LegendFit): any => ({
        ...doc.spec, title: undefined, width, height: doc.spec.height || 300,
        autosize: { type: 'fit-x', contains: 'padding' },
        padding: { left: PADDING, right: PADDING, top: PADDING + (padding?.top || 0), bottom: PADDING + (padding?.bottom || 0) },
        background: 'transparent',
        config: {
          font: 'system-ui',
          axis: { labelColor: color, titleColor: color, labelOverlap: 'greedy', gridOpacity: .14, domainOpacity: .2, tickOpacity: .2 },
          axisY: { labelLimit, labelSeparation: 3, titleLimit: doc.spec.height || 300 },
          axisX: { titleLimit: Math.max(60, width - labelLimit - 40) },
          legend: {
            labelColor: color, titleColor: color, rowPadding: 5, columnPadding: COLUMN_GAP, symbolLimit: 200,
            ...(side && { labelLimit: Math.floor(width / 3) }),
            ...(bottom && {
              orient: 'bottom', columns, titleLimit: legendWidth,
              layout: { bottom: { direction: 'vertical' }, top: { direction: 'vertical' } },
              labelLimit: Math.max(48, Math.floor(legendWidth / columns) - 24),
              ...entries,
            }),
          },
          view: { stroke: null },
          mark: { color: accent }, rule: { color: accent },
          range: { category, ...(dark && { ramp: ['#6384b2', '#83e6ed'] }) },
        },
        ...(layers && { layer: layers.filter((l: any) => !hidden.includes(l.name)).map((l: any) => { const { title: _title, ...layer } = l; return layer }) }),
      })
      const draw = async () => {
        let fit: LegendFit | undefined = { bottom: width < 640 }
        while (fit) {
          const spec = chartSpec(fit)
          if (spec.layer && !spec.layer.length) { host.replaceChildren(); return }
          spec.data = { values: doc.controls?.recent ? stabilizeSeries(spec, rows, visible) : visible }
          const container = document.createElement('div')
          // Compile only our closed subset; evaluate generated expressions without eval/new Function.
          const runtime = parse(compile(spec).spec, undefined, { ast: true })
          view?.finalize()
          view = new View(runtime, { renderer: 'svg', container, hover: true, expr: expressionInterpreter,
            loader: { load: async () => { throw new Error('External chart resources are disabled') }, sanitize: async () => { throw new Error('External chart links are disabled') } } as any })
          view.tooltip((_handler, _event, _item, value) => { if (!disposed) setTip(value && typeof value === 'object' ? Object.entries(value).slice(0, 8).map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`).join(' · ') : '') })
          await view.runAsync()
          if (disposed) return
          fit = fitLegends(view, Number(container.querySelector('svg')?.getAttribute('height')), width, side, fit)
          // The previous chart stays up until its replacement is laid out.
          if (!fit) host.replaceChildren(container)
        }
      }
      void draw().catch(fail)
    } catch { fail() }
    return () => { disposed = true; view?.finalize() }
  }, [doc, rows, recent, hidden, width, theme, layers, category, dark])
  const metric = (m: NonNullable<typeof doc.metrics>[number]) => {
    const selected = m.window ? rows.slice(-m.window) : rows
    const data = selected.map(r => r[m.field]).filter((x): x is number => typeof x === 'number')
    const last = selected.at(-1)?.[m.field]
    const value = m.aggregate === 'last' ? (typeof last === 'number' ? last : undefined) : data.length ? data.reduce((a, b) => a + b, 0) / data.length : undefined
    return value === undefined ? '—' : m.percent ? `${(value * 100).toFixed(2)}%` : new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value)
  }
  return <div className="artifact-chart">
    {!!doc.metrics?.length && <div className="artifact-metrics">{doc.metrics.map((m, i) => <div key={i}><strong>{metric(m)}</strong><span>{m.label}</span></div>)}</div>}
    {doc.spec.title && <div className="artifact-chart-title">{doc.spec.title}</div>}
    <div ref={el} className="artifact-chart-plot" role="img" aria-label={doc.title} />
    {failed && <p role="alert">{t('timeline.artifact.chartFailed')}</p>}
    <div className="artifact-chart-tooltip" aria-live="off">{tip}</div>
    <div className="artifact-chart-controls">
      {doc.controls?.recent && <label><input type="checkbox" checked={recent} onChange={e => setRecent(e.target.checked)} /> {t('timeline.artifact.latest', { count: doc.controls.recent })}</label>}
      {layers?.filter((l: any) => l.name).map((l: any) => <label key={l.name}><input type="checkbox" checked={!hidden.includes(l.name)} onChange={e => setHidden(a => e.target.checked ? a.filter(x => x !== l.name) : [...a, l.name])} /><span className="artifact-series-swatch" aria-hidden="true" style={{ background: l.mark?.color || 'var(--foxwarm-color-accent)' }} />{l.title || l.name}</label>)}
      {doc.controls?.smoothing && <label className="artifact-range">{t('timeline.artifact.smoothing')} <output>{windowSize}</output><input aria-label={t('timeline.artifact.smoothingWindow')} type="range" min="1" max="200" value={windowSize} onChange={e => setWindowSize(Number(e.target.value))} /></label>}
    </div>

  </div>
}
