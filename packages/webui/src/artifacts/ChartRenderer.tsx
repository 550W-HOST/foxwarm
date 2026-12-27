import { useEffect, useMemo, useRef, useState } from 'react'
import { compile } from 'vega-lite'
import { View, parse } from 'vega'
import { expressionInterpreter } from 'vega-interpreter'
import { validateChartDocument } from '../../../shared/src/artifacts/chart'
import type { StoredArtifact } from '../../../shared/src/artifacts/types'
// Keep category hues distinct even when the theme accent matches a series color.
const categories = {
  light: [
    '#3974bc', '#dc7731', '#299884', '#bc527b', '#8263bc', '#bb9423', '#53923f', '#a45339', '#319ec5', '#73798a',
    '#223f79', '#ed9da0', '#086358', '#803661', '#b89be1', '#875c03', '#96ba55', '#d84237', '#126878', '#454555',
  ],
  dark: [
    '#73a9ef', '#f2a55f', '#3bc2aa', '#ed80aa', '#b29aef', '#e3ca59', '#89c56b', '#cb7660', '#60cce9', '#a4adbf',
    '#5170c9', '#ffbea6', '#218b79', '#ba508e', '#e0c5fa', '#b18c35', '#cee98a', '#f65b51', '#308aa9', '#d9dce6',
  ],
}

export default function ChartRenderer({ artifact }: { artifact: StoredArtifact }) {
  const doc = useMemo(() => validateChartDocument(artifact.document), [artifact.document])
  const [windowSize, setWindowSize] = useState(doc.controls?.smoothing?.window || 20)
  const [recent, setRecent] = useState(true), [hidden, setHidden] = useState<string[]>([])
  const [error, setError] = useState(''), [tip, setTip] = useState('')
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
    let view: View | undefined, disposed = false
    const container = document.createElement('div'); el.current.replaceChildren(container)
    setError(''); setTip('')
    try {
      const style = getComputedStyle(el.current)
      const color = style.color, accent = style.getPropertyValue('--foxwarm-color-accent').trim() || '#8873e6'
      // Bottom legends start after the y-axis labels. Reserve more room for pinned side legends.
      const channels = [doc.spec, ...(layers || [])].flatMap(s => Object.values(s.encoding || {}))
      const side = channels.some((c: any) => ['left', 'right'].includes(c.legend?.orient))
      const labelLimit = Math.max(40, Math.min(220, Math.floor(width / 2), width - (side ? 190 : 150)))
      const legendWidth = Math.max(64, width - labelLimit - 32)
      const columns = width >= 480 && !side ? 2 : 1
      const visible = recent && doc.controls?.recent ? rows.slice(-doc.controls.recent) : rows
      const spec: any = {
        ...doc.spec, title: undefined, width, height: doc.spec.height || 300,
        autosize: { type: 'fit-x', contains: 'padding' },
        data: { values: visible },
        background: 'transparent',
        config: {
          font: 'system-ui',
          axis: { labelColor: color, titleColor: color, labelOverlap: 'greedy', gridOpacity: .14, domainOpacity: .2, tickOpacity: .2 },
          axisY: { labelLimit, labelSeparation: 3, titleLimit: doc.spec.height || 300 },
          axisX: { titleLimit: Math.max(60, width - labelLimit - 40) },
          legend: {
            labelColor: color, titleColor: color, rowPadding: 5,
            ...(width < 640 && {
              orient: 'bottom', columns, titleLimit: legendWidth,
              layout: { bottom: { direction: 'vertical' } },
              labelLimit: Math.max(48, Math.floor(legendWidth / columns) - 24),
            }),
          },
          view: { stroke: null },
          mark: { color: accent }, rule: { color: accent },
          range: { category, ...(dark && { ramp: ['#6384b2', '#83e6ed'] }) },
        },
      }
      if (layers) spec.layer = layers.filter((l: any) => !hidden.includes(l.name)).map((l: any) => { const { title: _title, ...layer } = l; return layer })
      // Keep the full nominal color domain when Latest removes early series.
      if (visible !== rows) for (const unit of [spec, ...(spec.layer || [])]) {
        const c = unit.encoding?.color
        if (c?.type !== 'nominal' || !c.field || c.aggregate || c.bin || c.timeUnit || c.scale === null || c.scale?.domain) continue
        const values = [...new Set(rows.map(row => row[c.field]).filter(v => v != null))]
        unit.encoding = { ...unit.encoding, color: { ...c, scale: { ...c.scale, domain: { unionWith: values } } } }
      }
      if (spec.layer && !spec.layer.length) { el.current.replaceChildren(); return }
      // Compile only our closed subset; evaluate generated expressions without eval/new Function.
      const runtime = parse(compile(spec).spec, undefined, { ast: true })
      view = new View(runtime, { renderer: 'svg', container, hover: true, expr: expressionInterpreter,
        loader: { load: async () => { throw new Error('External chart resources are disabled') }, sanitize: async () => { throw new Error('External chart links are disabled') } } as any })
      view.tooltip((_handler, _event, _item, value) => { if (!disposed) setTip(value && typeof value === 'object' ? Object.entries(value).slice(0, 8).map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`).join(' · ') : '') })
      void view.runAsync().catch(() => { if (!disposed) setError('Chart could not be rendered') })
    } catch { setError('Chart could not be rendered') }
    return () => { disposed = true; view?.finalize(); container.remove() }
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
    {error && <p role="alert">{error}</p>}
    <div className="artifact-chart-tooltip" aria-live="off">{tip}</div>
    <div className="artifact-chart-controls">
      {doc.controls?.recent && <label><input type="checkbox" checked={recent} onChange={e => setRecent(e.target.checked)} /> Latest {doc.controls.recent}</label>}
      {layers?.filter((l: any) => l.name).map((l: any) => <label key={l.name}><input type="checkbox" checked={!hidden.includes(l.name)} onChange={e => setHidden(a => e.target.checked ? a.filter(x => x !== l.name) : [...a, l.name])} /><span className="artifact-series-swatch" aria-hidden="true" style={{ background: l.mark?.color || 'var(--foxwarm-color-accent)' }} />{l.title || l.name}</label>)}
      {doc.controls?.smoothing && <label className="artifact-range">Smoothing <output>{windowSize}</output><input aria-label="Smoothing window" type="range" min="1" max="200" value={windowSize} onChange={e => setWindowSize(Number(e.target.value))} /></label>}
    </div>

  </div>
}
