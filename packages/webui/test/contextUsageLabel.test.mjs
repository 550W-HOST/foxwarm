// The context usage label and legend: native capacity is the compaction threshold, the
// percentage rounds down, and a Session without a threshold keeps the plain free-context row.
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const webuiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outdir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-context-usage-test-'))
const entry = path.join(outdir, 'entry.tsx')
await esbuild.build({
  stdin: {
    contents: `export { default as ContextUsageLabel, ActiveContextUsageLabel } from ${JSON.stringify(path.join(webuiRoot, 'src/components/ContextUsageLabel.tsx'))}\nexport { getContextScrollbarContextUsage } from ${JSON.stringify(path.join(webuiRoot, 'src/components/contextScrollbarModel.ts'))}\nexport { createElement } from 'react'\nexport { renderToStaticMarkup } from 'react-dom/server'\n`,
    resolveDir: webuiRoot,
    loader: 'tsx',
    sourcefile: entry,
  },
  outfile: path.join(outdir, 'label.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  jsx: 'automatic',
  // react-dom/server's Node build requires Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'silent',
})
const { ContextUsageLabel, ActiveContextUsageLabel, getContextScrollbarContextUsage, createElement, renderToStaticMarkup } = await import(pathToFileURL(path.join(outdir, 'label.mjs')).href)

test('pruning scales the last reported usage until the next measured reply', () => {
  const reply = (seq, contextTokens) => ({ role: 'model', parts: [{ text: 'done' }], __meta: { seq, usage: { contextTokens } } })
  const activeMessages = [reply(7, 8000)]
  activeMessages[0].__meta.pruningEstimate = { seq: 7, before: 6000, after: 1500 }
  const label = () => renderToStaticMarkup(createElement(ActiveContextUsageLabel, {
    context: getContextScrollbarContextUsage(activeMessages, 10000), compactThreshold: 10000,
  }))
  assert.match(label(), /Context usage 20%/)
  activeMessages.push(reply(8, 3100))
  assert.match(label(), /Context usage 31%/)
})

const usage = (usedTokens, capacityTokens) => ({ usedTokens, freeTokens: Math.max(0, capacityTokens - usedTokens), capacityTokens, usageAnchorKey: null })
const render = props => {
  const html = renderToStaticMarkup(createElement(ContextUsageLabel, { legendStats: [], ...props }))
  const text = pattern => html.match(pattern)?.[1]
  return {
    html,
    label: text(/<button[^>]*>([^<]*)<\/button>/),
    note: text(/data-context-compaction-note="true">([^<]*)</),
    free: [...html.matchAll(/legend-label">([^<]*)</g)].at(-1)?.[1],
  }
}

test('the percentage rounds down and reaches 100% only at the threshold', () => {
  assert.equal(render({ contextUsage: usage(50750, 51000), compaction: true }).label, '99%')
  assert.equal(render({ contextUsage: usage(51000, 51000), compaction: true }).label, '100%')
  assert.equal(render({ contextUsage: usage(29000, 100000), compaction: true }).label, '29%')
  assert.match(render({ contextUsage: usage(50750, 51000), compaction: true }).html, /aria-label="Context usage 99%, show details"/)
})

test('a threshold capacity notes automatic compaction and the model window', () => {
  const native = render({ contextUsage: usage(51000, 170000), compaction: true, contextWindow: 200000 })
  assert.equal(native.note, 'Auto-compacts at 100% · 200K context window')
  assert.equal(native.free, 'left before compaction')
  assert.equal(render({ contextUsage: usage(51000, 170000), compaction: true }).note, 'Auto-compacts at 100%')
})

test('without a threshold, and for agent-reported usage, the legend keeps free context', () => {
  // A scoped viewer of an ACP Session sees neither its runtime nor a threshold.
  const scopedAcp = render({ contextUsage: null })
  assert.equal(scopedAcp.label, '–')
  assert.equal(scopedAcp.note, undefined)
  assert.equal(scopedAcp.free, 'free context')
  const reported = render({ contextUsage: null, compaction: false, reportedContext: usage(12500, 50000), contextWindow: null })
  assert.equal(reported.label, '25%')
  assert.equal(reported.note, undefined)
  assert.equal(reported.free, 'free context')
})
