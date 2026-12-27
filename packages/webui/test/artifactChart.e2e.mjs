import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'

async function withChart(chart, check) {
  const bundle = await build({
    stdin: { contents: `import { createRoot } from 'react-dom/client'
      import Chart from './src/artifacts/ChartRenderer'
      createRoot(document.querySelector('main')).render(<Chart artifact={{document: ${JSON.stringify(chart)} }} />)`,
    loader: 'tsx', resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
    bundle: true, jsx: 'automatic', write: false, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent('<main style="width:900px"></main>')
    await page.addStyleTag({ content: await readFile(new URL('../src/artifacts/artifacts.css', import.meta.url), 'utf8') })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.waitForSelector('.artifact-chart-plot .role-mark path')
    await check(page)
  } finally { await browser.close() }
}

test('stacked chart keeps the full axis and distinct legend entries when its pane resizes', async () => {
  const stages = Array.from({ length: 16 }, (_, i) => `Stage ${String(i + 1).padStart(2, '0')}`)
  const chart = {
    type: 'chart', schemaVersion: 1, title: 'Pipeline share',
    data: ['First run with a cold cache', 'Second run using cached stages'].flatMap(run =>
      stages.map(stage => ({ run, stage, share: 100 / stages.length }))),
    spec: { mark: 'bar', title: 'A long comparison title for the share of time spent in each stage of the pipeline', encoding: {
      y: { field: 'run', type: 'nominal', title: null },
      x: { field: 'share', type: 'quantitative', scale: { domain: [0, 100] } },
      color: { field: 'stage', type: 'nominal', title: 'Stage name and execution phase of the pipeline' },
    } },
  }
  await withChart(chart, async page => {
    for (const [width, dark] of [[900, false], [320, true], [520, true], [900, true]]) {
      await page.evaluate((width, dark) => {
        document.documentElement.classList.toggle('dark', dark)
        document.querySelector('main').style.width = `${width}px`
      }, width, dark)
      await page.waitForFunction(w => document.querySelector('.artifact-chart-plot svg')?.width.baseVal.value === w, {}, width)
      const result = await page.$eval('.artifact-chart-plot', plot => {
        const bounds = plot.getBoundingClientRect()
        const labels = [...plot.querySelectorAll('text')].filter(t => t.getAttribute('opacity') !== '0')
        const legend = plot.querySelector('.role-legend').getBoundingClientRect()
        const bars = plot.querySelector('.role-mark').getBoundingClientRect()
        const fills = selector => [...new Set([...plot.querySelectorAll(selector)].map(el => el.getAttribute('fill')))].sort()
        return {
          outside: labels.filter(el => {
            const r = el.getBoundingClientRect()
            return r.left < bounds.left - 1 || r.right > bounds.right + 1
          }).map(el => el.textContent),
          ticks: labels.filter(t => t.closest('.role-axis-label')).map(el => el.textContent),
          plotWidth: bars.width,
          stages: [...plot.querySelectorAll('.role-legend-label text')].map(el => el.textContent).sort(),
          below: legend.top >= bars.bottom, colors: fills('.role-legend-symbol path'), bars: fills('.role-mark path'),
        }
      })
      assert.deepEqual(result.outside, [])
      assert.ok(result.plotWidth > 100)
      assert.ok(result.ticks.includes('100'))
      assert.deepEqual(result.stages, stages)
      assert.equal(result.below, width < 640)
      assert.equal(result.colors.length, stages.length)
      assert.deepEqual(result.colors, result.bars)
    }
  })
})

test('Latest keeps the same color for the last series when other series disappear', async () => {
  const chart = {
    type: 'chart', schemaVersion: 1, title: 'Filtered runs',
    data: ['A', 'B', 'C'].flatMap(series => [1, 2].map(step => ({ series, step, value: step * series.charCodeAt(0) }))),
    controls: { recent: 2 },
    spec: { mark: 'line', encoding: {
      x: { field: 'step', type: 'quantitative' }, y: { field: 'value', type: 'quantitative' },
      color: { field: 'series', type: 'nominal' },
    } },
  }
  await withChart(chart, async page => {
    const seriesC = () => page.$eval('.role-mark path[aria-label*="series: C"]', el => el.getAttribute('stroke'))
    const latest = await seriesC()
    await page.click('input[type=checkbox]')
    await page.waitForFunction(() => document.querySelectorAll('.role-mark path').length === 3)
    assert.equal(await seriesC(), latest)
  })
})
