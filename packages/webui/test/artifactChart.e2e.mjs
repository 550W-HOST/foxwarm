import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'

const label = i => `experiment-run-${String(i).padStart(2, '0')}-lr0.001`

function runs(count, { steps = 6, ...rest } = {}) {
  return {
    type: 'chart', schemaVersion: 1, title: 'Runs',
    data: Array.from({ length: count }, (_, i) => Array.from({ length: steps }, (_, step) => ({ run: label(i + 1), step, loss: i + step / 10 }))).flat(),
    ...rest,
    spec: { mark: 'line', ...rest.spec, encoding: {
      x: { field: 'step', type: 'quantitative' }, y: { field: 'loss', type: 'quantitative' },
      color: { field: 'run', type: 'nominal', title: 'Run' }, ...rest.spec?.encoding,
    } },
  }
}

// Wait until the drawn chart stays the same for several frames.
const settle = page => page.evaluate(() => new Promise(resolve => {
  let last, frames = 0
  const check = () => {
    const chart = document.querySelector('.artifact-chart-plot')?.firstElementChild
    frames = chart && chart === last && chart.querySelector('.role-mark path') ? frames + 1 : 0
    last = chart
    if (frames > 8) resolve(); else requestAnimationFrame(check)
  }
  check()
}))

async function resize(page, width, dark = false) {
  await page.evaluate((width, dark) => {
    document.documentElement.classList.toggle('dark', dark)
    document.querySelector('main').style.width = `${width}px`
  }, width, dark)
  await settle(page)
}

async function toggleLatest(page) {
  await page.click('input[type=checkbox]')
  await settle(page)
}

const read = page => page.$eval('.artifact-chart-plot', plot => {
  const bounds = plot.getBoundingClientRect(), svg = plot.querySelector('svg').getBoundingClientRect()
  const left = Math.max(bounds.left, svg.left), right = Math.min(bounds.right, svg.right)
  const top = Math.max(bounds.top, svg.top), bottom = Math.min(bounds.bottom, svg.bottom)
  const texts = [...plot.querySelectorAll('text')].filter(t => t.getAttribute('opacity') !== '0')
  const paint = el => {
    const value = ['stroke', 'fill'].map(name => el.getAttribute(name)).find(v => v && v !== 'none' && v !== 'transparent')
    // Compare the outline kind, not its size: legend symbols are larger than marks.
    return { color: value, shape: el.getAttribute('d').replace(/[^A-Za-z]/g, '') }
  }
  const frame = plot.querySelector('.role-frame > g > path.background')?.getBoundingClientRect()
  const legends = [...plot.querySelectorAll('.role-legend')]
  return {
    outside: texts.filter(el => {
      const r = el.getBoundingClientRect()
      return r.left < left - 1 || r.right > right + 1 || r.top < top - 1 || r.bottom > bottom + 1
    }).map(el => el.textContent),
    legends: legends.length,
    labels: [...plot.querySelectorAll('.role-legend-label text')].map(el => el.textContent),
    symbols: [...plot.querySelectorAll('.role-legend-symbol path')].map(paint),
    marks: Object.fromEntries([...plot.querySelectorAll('.role-mark path[aria-label]')].map(el => [/run: ([^;]+)/i.exec(el.getAttribute('aria-label'))?.[1], paint(el)])),
    plot: frame && { width: frame.width, height: frame.height, bottom: frame.bottom, right: frame.right },
    legendTop: legends[0]?.getBoundingClientRect().top, legendLeft: legends[0]?.getBoundingClientRect().left,
  }
})

const names = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => label(from + i))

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
      await resize(page, width, dark)
      const result = await page.$eval('.artifact-chart-plot', plot => {
        const bounds = plot.getBoundingClientRect()
        const labels = [...plot.querySelectorAll('text')].filter(t => t.getAttribute('opacity') !== '0')
        const legend = plot.querySelector('.role-legend').getBoundingClientRect()
        const bars = plot.querySelector('.role-mark').getBoundingClientRect()
        const fills = selector => [...new Set([...plot.querySelectorAll(selector)].map(el => el.getAttribute('fill')))].sort()
        return {
          outside: labels.filter(el => {
            const r = el.getBoundingClientRect()
            return r.left < bounds.left - 1 || r.right > bounds.right + 1 || r.top < bounds.top - 1 || r.bottom > bounds.bottom + 1
          }).map(el => el.textContent),
          ticks: labels.filter(t => t.closest('.role-axis-label')).map(el => el.textContent),
          plotWidth: bars.width,
          stages: [...plot.querySelectorAll('.role-legend-label text')].map(el => el.textContent).sort(),
          below: legend.top >= bars.bottom, colors: fills('.role-legend-symbol path'), bars: fills('.role-mark path'),
        }
      })
      assert.deepEqual(result.outside, [], `text outside the ${width}px pane`)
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

for (const [count, height, width] of [[25, 300, 900], [15, 160, 900], [40, 300, 700], [20, 300, 320]]) {
  test(`a legend with ${count} series stays complete at ${width}px wide and ${height}px high`, async () => {
    await withChart(runs(count, { spec: { height } }), async page => {
      await resize(page, width)
      const result = await read(page)
      assert.deepEqual(result.outside, [])
      assert.deepEqual(result.labels, names(1, count))
      assert.ok(result.plot.height >= height - 1, `plot height ${result.plot.height}`)
      assert.ok(result.plot.width > width * .6, `plot width ${result.plot.width}`)
    })
  })
}

test('long names that share a prefix stay readable in the legend', async () => {
  const chart = runs(3)
  for (const row of chart.data) row.run = `experiment-with-a-long-shared-prefix-${row.run}`
  await withChart(chart, async page => {
    for (const width of [900, 480]) {
      await resize(page, width)
      const result = await read(page)
      assert.deepEqual(result.outside, [])
      assert.deepEqual(result.labels, names(1, 3).map(name => `experiment-with-a-long-shared-prefix-${name}`))
    }
  })
})

test('a long legend keeps the position its author chose', async () => {
  for (const orient of ['right', 'left', 'top', 'bottom', 'bottom-right']) {
    await withChart(runs(25, { spec: { encoding: { color: { field: 'run', type: 'nominal', legend: { orient } } } } }), async page => {
      const result = await read(page)
      assert.deepEqual(result.outside, [], orient)
      assert.deepEqual(result.labels, names(1, 25), orient)
      assert.ok(result.plot.height >= 299 && result.plot.width > 500, orient)
      if (orient === 'right') assert.ok(result.legendLeft >= result.plot.right)
      if (orient === 'left') assert.ok(result.legendLeft < 100)
      if (orient === 'top') assert.ok(result.legendTop < result.plot.bottom - 300)
      if (orient === 'bottom') assert.ok(result.legendTop >= result.plot.bottom)
    })
  }
})

for (const [name, sort, order] of [['default', undefined, 1], ['descending', 'descending', -1]]) {
  test(`Latest lists only the visible series and keeps their colors with ${name} sort`, async () => {
    // The latest rows are runs 3 and 1, so neither data order nor filtered order matches the full order.
    const chart = runs(25, { controls: { recent: 12 }, spec: { encoding: { color: { field: 'run', type: 'nominal', ...(sort && { sort }) } } } })
    const tail = [label(3), label(1)]
    chart.data = [...chart.data.filter(row => !tail.includes(row.run)), ...tail.flatMap(run => chart.data.filter(row => row.run === run))]
    await withChart(chart, async page => {
      const latest = await read(page)
      const expected = [label(1), label(3)]
      assert.deepEqual(latest.labels, order > 0 ? expected : expected.reverse())
      latest.labels.forEach((run, i) => assert.equal(latest.symbols[i].color, latest.marks[run].color))
      await toggleLatest(page)
      const all = await read(page)
      assert.deepEqual(all.labels, order > 0 ? names(1, 25) : names(1, 25).reverse())
      for (const run of tail) assert.equal(all.marks[run].color, latest.marks[run].color, run)
    })
  })
}

for (const type of ['nominal', 'ordinal']) {
  test(`color and shape share one legend when Latest hides ${type} series`, async () => {
    const field = { field: 'run', type, title: 'Run' }
    await withChart(runs(4, { controls: { recent: 12 }, spec: { mark: 'point', encoding: { color: field, shape: field } } }), async page => {
      const latest = await read(page)
      assert.equal(latest.legends, 1)
      assert.deepEqual(latest.labels, names(3, 4))
      latest.labels.forEach((run, i) => assert.deepEqual(latest.symbols[i], latest.marks[run]))
      if (type === 'ordinal') return
      await toggleLatest(page)
      const all = await read(page)
      assert.equal(all.legends, 1)
      assert.deepEqual(all.labels, names(1, 4))
      for (const run of names(3, 4)) assert.deepEqual(all.marks[run], latest.marks[run])
    })
  })
}

test('Latest respects the domain and range written by the chart author', async () => {
  const range = ['#112233', '#445566', '#778899']
  await withChart(runs(3, { controls: { recent: 6 }, spec: { encoding: { color: { field: 'run', type: 'nominal', scale: { domain: names(1, 3).reverse(), range } } } } }), async page => {
    const latest = await read(page)
    assert.equal(latest.marks[label(3)].color, range[0])
    assert.deepEqual(latest.labels, names(1, 3).reverse())
  })
  await withChart(runs(3, { controls: { recent: 6 }, spec: { encoding: { color: { field: 'run', type: 'nominal', scale: { range } } } } }), async page => {
    assert.equal((await read(page)).marks[label(3)].color, range[2])
  })
})

test('layers that share a series field keep one legend and stable colors with Latest', async () => {
  const color = { field: 'run', type: 'nominal', title: 'Run' }
  const chart = runs(5, { controls: { recent: 12 } })
  chart.spec = { encoding: { ...chart.spec.encoding, color }, layer: [{ name: 'line', mark: 'line' }, { name: 'dots', mark: 'point', encoding: { color: { field: 'run', type: 'nominal' } } }] }
  await withChart(chart, async page => {
    const latest = await read(page)
    assert.equal(latest.legends, 1)
    assert.deepEqual(latest.labels, names(4, 5))
    await toggleLatest(page)
    const all = await read(page)
    assert.equal(all.legends, 1)
    assert.deepEqual(all.labels, names(1, 5))
    for (const run of names(4, 5)) assert.equal(all.marks[run].color, latest.marks[run].color)
  })
})

test('the first eight colors stay apart with simulated red-green color blindness', async () => {
  // Machado et al. (2009), severity 1, applied to linear RGB. Distances are CIE76.
  const simulations = {
    protanopia: [[.1523, 1.0526, -.2049], [.1145, .7863, .0992], [-.0039, -.0481, 1.052]],
    deuteranopia: [[.3673, .8606, -.228], [.2801, .6725, .0474], [-.0118, .0429, .9689]],
  }
  const multiply = (matrix, v) => matrix.map(row => row.reduce((sum, x, i) => sum + x * v[i], 0))
  const lab = (hex, simulation) => {
    const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    const seen = multiply(simulation, rgb).map(v => Math.min(1, Math.max(0, v)))
    const [x, y, z] = multiply([[.4339, .3762, .1899], [.2126, .7152, .0722], [.0178, .1095, .8727]], seen)
      .map(t => t > .008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
  }
  await withChart(runs(8), async page => {
    for (const dark of [false, true]) {
      await resize(page, 900, dark)
      const colors = (await read(page)).symbols.map(symbol => symbol.color)
      assert.equal(colors.length, 8)
      for (const [name, matrix] of Object.entries(simulations)) {
        const seen = colors.map(color => lab(color, matrix))
        seen.forEach((a, i) => seen.slice(0, i).forEach((b, j) => {
          const distance = Math.hypot(...a.map((x, k) => x - b[k]))
          assert.ok(distance > 8, `${name}, ${dark ? 'dark' : 'light'}: colors ${j + 1} and ${i + 1} are ${distance.toFixed(1)} apart`)
        }))
      }
    }
  })
})

test('color and shape on different fields keep separate legends when their categories match', async () => {
  const chart = {
    type: 'chart', schemaVersion: 1, title: 'Predictions',
    data: [['a', 'c'], ['b', 'b'], ['c', 'a']].map(([predicted, actual], x) => ({ predicted, actual, x })),
    controls: { recent: 2 },
    spec: { mark: 'point', encoding: {
      x: { field: 'x', type: 'quantitative' },
      color: { field: 'predicted', type: 'nominal' }, shape: { field: 'actual', type: 'nominal' },
    } },
  }
  await withChart(chart, async page => {
    const latest = await read(page)
    assert.equal(latest.legends, 2)
    assert.deepEqual(latest.labels, ['b', 'c', 'a', 'b'])
    await toggleLatest(page)
    const all = await read(page)
    assert.equal(all.legends, 2)
    assert.deepEqual(all.labels, ['a', 'b', 'c', 'a', 'b', 'c'])
  })
})

test('the legend drops series that only a hidden layer shows', async () => {
  const chart = {
    type: 'chart', schemaVersion: 1, title: 'Layers',
    data: [['a', 'x'], ['b', 'y'], ['c', 'z']].map(([c, s], step) => ({ c, s, step })),
    controls: { recent: 2 },
    spec: {
      encoding: { x: { field: 'step', type: 'quantitative' }, color: { field: 'c', type: 'nominal' } },
      layer: [{ name: 'first', mark: 'point' }, { name: 'second', mark: 'circle', encoding: { color: { field: 's', type: 'nominal' } } }],
    },
  }
  await withChart(chart, async page => {
    assert.deepEqual((await read(page)).labels, ['b', 'c', 'y', 'z'])
    await page.evaluate(() => [...document.querySelectorAll('label')].find(l => l.textContent === 'first').click())
    await settle(page)
    assert.deepEqual((await read(page)).labels, ['y', 'z'])
  })
})

test('controls, errors and the sandbox follow the UI language; authored text and a running preview stay', async () => {
  const chart = { ...runs(2), controls: { recent: 4, smoothing: { field: 'loss', as: 'smooth', window: 5 } } }
  const bundle = await build({
    stdin: { contents: `import { createRoot } from 'react-dom/client'
      import Chart from './src/artifacts/ChartRenderer'
      import Preview from './src/artifacts/ReactRenderer'
      import Picture from './src/artifacts/ImageRenderer'
      import { setLocalePreference } from './src/i18n'
      window.setLanguage = setLocalePreference
      const receipt = { sessionId: 's', artifactId: 'a', revision: 1, title: 'Preview title' }
      const preview = code => ({ receipt, document: {}, compiled: code })
      createRoot(document.querySelector('main')).render(<>
        <Chart artifact={{ document: ${JSON.stringify(chart)} }} />
        <section id="ok"><Preview artifact={preview("document.getElementById('root').textContent = 'Authored text'")} /></section>
        <section id="bad"><Preview artifact={preview('Promise.reject()')} /></section>
        <section id="image"><Picture artifact={{ receipt, document: { type: 'image', schemaVersion: 1, title: 'Photo', mimeType: 'image/png', width: 10, height: 10 } }} /></section>
      </>)`,
    loader: 'tsx', resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
    bundle: true, jsx: 'automatic', write: false, define: { 'process.env.NODE_ENV': '"production"' },
  })
  // The preview needs a secure context, which about:blank isn't. The image request gets a 404.
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><main style="width:900px"></main>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    await page.addStyleTag({ content: await readFile(new URL('../src/artifacts/artifacts.css', import.meta.url), 'utf8') })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.waitForSelector('.artifact-chart-plot .role-mark path')
    const text = selector => page.$eval(selector, element => (element.innerText ?? element.textContent).replace(/\s+/g, ' ').trim())
    assert.equal(await text('.artifact-chart-controls'), 'Latest 4 Smoothing 5')
    await page.evaluate(() => window.setLanguage('zh-CN'))
    assert.equal(await text('.artifact-chart-controls'), '最近 4 条 平滑 5')
    assert.equal(await page.$eval('input[type=range]', input => input.getAttribute('aria-label')), '平滑窗口')
    assert.equal(await text('.role-legend-title'), 'Run')
    assert.equal(await text('#ok'), '运行 重置 运行交互预览')
    await page.waitForFunction(() => document.querySelector('#image')?.innerText.trim() === '图片不可用')

    await page.click('#bad .artifact-run-placeholder')
    await page.waitForSelector('#bad [role=alert]')
    assert.equal(await text('#bad [role=alert]'), '未处理的错误')

    await page.click('#ok .artifact-run-placeholder')
    await page.waitForSelector('#ok iframe[data-ready]')
    assert.equal(await text('#ok .artifact-run-controls'), '停止 重置')
    const outer = await (await page.$('#ok iframe')).contentFrame()
    assert.equal(await outer.$eval('iframe', frame => frame.title), '交互内容')
    const inner = await (await outer.$('iframe')).contentFrame()
    assert.equal(await inner.$eval('#root', root => root.textContent), 'Authored text')
    // A language switch relabels the controls without restarting the preview.
    await inner.evaluate(() => { document.body.dataset.kept = 'yes' })
    await page.evaluate(() => window.setLanguage('en'))
    assert.equal(await text('#ok .artifact-run-controls'), 'Stop Reset')
    assert.equal(await inner.$eval('body', body => body.dataset.kept), 'yes')
  } finally { await browser.close(); server.close() }
})
