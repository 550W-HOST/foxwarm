// The product screenshot switch and the atlas generator's placement and output, without a
// browser: a stand-in page writes a minimal PNG.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shot, screenshotDir } from './screenshots.mjs'
import { buildAtlas, loadJourneys } from '../atlas/generate.mjs'

// A PNG signature and IHDR header are enough for the generator's size reader.
function png(width, height) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8); bytes.write('IHDR', 12); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20)
  return bytes
}

function fakePage(state) {
  return {
    evaluate: async () => state,
    viewport: () => ({ width: state.width, height: state.height, deviceScaleFactor: 1 }),
    screenshot: async ({ path }) => writeFile(path, png(state.width, state.height)),
  }
}

async function withScreenshotDir(dir, action) {
  const previous = process.env.FOXWARM_SCREENSHOT_DIR
  if (dir) process.env.FOXWARM_SCREENSHOT_DIR = dir; else delete process.env.FOXWARM_SCREENSHOT_DIR
  try { return await action() } finally {
    if (previous === undefined) delete process.env.FOXWARM_SCREENSHOT_DIR; else process.env.FOXWARM_SCREENSHOT_DIR = previous
  }
}

test('screenshots are off without FOXWARM_SCREENSHOT_DIR', async () => {
  await withScreenshotDir(undefined, async () => {
    assert.equal(screenshotDir(import.meta.url), undefined)
    let touched = false
    const page = { evaluate: async () => { touched = true }, screenshot: async () => { touched = true } }
    assert.equal(await shot(page, { journey: 'J03', step: 'reply', caption: 'x' }), undefined)
    assert.equal(touched, false)
  })
})

test('shot() writes a PNG and its record in the calling file\'s directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fw-atlas-shot-'))
  try {
    await withScreenshotDir(root, async () => {
      const page = fakePage({ locale: 'zh-CN', theme: 'dark', mode: 'simple', width: 390, height: 844 })
      const first = await shot(page, { journey: 'J12', step: 'simple-home', caption: 'Simple mode' })
      const second = await shot(page, { journey: 'J12', step: 'simple-home', caption: 'Again' })
      assert.equal(first, join(root, 'productAtlas.test', 'J12-simple-home-zh-CN-phone-simple-dark.png'))
      assert.equal(second, join(root, 'productAtlas.test', 'J12-simple-home-zh-CN-phone-simple-dark-2.png'))
      const record = JSON.parse(await readFile(first.replace(/\.png$/, '.json'), 'utf8'))
      assert.deepEqual({ ...record, commit: undefined, capturedAt: undefined }, {
        journey: 'J12', step: 'simple-home', caption: 'Simple mode', locale: 'zh-CN',
        viewport: { width: 390, height: 844, deviceScaleFactor: 1 }, mode: 'simple', theme: 'dark',
        source: 'packages/webui/test/productAtlas.test.mjs', device: 'phone', commit: undefined, capturedAt: undefined,
      })
      await assert.rejects(shot(page, { journey: 'J12', caption: 'no step' }), /journey, step and caption/)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the journey manifest has unique IDs and named sources', async () => {
  const journeys = await loadJourneys()
  assert.ok(journeys.length >= 14)
  for (const journey of journeys) {
    assert.match(journey.id, /^J\d{2}$/)
    assert.ok(journey.slug && journey.title && journey.titleZh && journey.behaviors?.length, journey.id)
    for (const behavior of journey.behaviors) assert.ok(existsSync(new URL(`../../../docs/code-index/behaviors/${behavior}.md`, import.meta.url)), `${journey.id} ${behavior}`)
    for (const step of journey.steps) {
      assert.match(step.id, /^[a-z][a-z0-9-]*$/)
      for (const source of step.sources || []) {
        if (source.tour) assert.ok(existsSync(new URL(`../atlas/tours/${source.tour}.mjs`, import.meta.url)), `${journey.id}.${step.id} tour ${source.tour}`)
        else assert.ok(existsSync(new URL(source.test, import.meta.url)), `${journey.id}.${step.id} test ${source.test}`)
      }
    }
  }
})

test('the atlas places recorded and pattern-matched screenshots and writes both indexes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fw-atlas-build-'))
  try {
    const raw = join(root, 'raw'), out = join(root, 'out')
    await mkdir(join(raw, 'conversation'), { recursive: true })
    await mkdir(join(raw, 'mainHostModelPicker.e2e'), { recursive: true })
    await writeFile(join(raw, 'conversation/J03-reply-en-desktop-full.png'), png(1440, 900))
    await writeFile(join(raw, 'conversation/J03-reply-en-desktop-full.json'), JSON.stringify({ journey: 'J03', step: 'reply', caption: 'The reply', locale: 'en', device: 'desktop', mode: 'full', theme: 'light', viewport: { width: 1440, height: 900 }, source: 'packages/webui/atlas/tours/conversation.mjs', commit: 'abc123' }))
    await writeFile(join(raw, 'mainHostModelPicker.e2e/narrow-dark.png'), png(390, 700))
    await writeFile(join(raw, 'mainHostModelPicker.e2e/unlisted.png'), png(10, 10))
    const journeys = [
      { id: 'J03', slug: 'conversation', title: 'Conversation', titleZh: '对话', summary: 'Talk.', behaviors: ['messages-and-turns'], steps: [{ id: 'reply', title: 'Reply', titleZh: '回复', sources: [{ tour: 'conversation' }] }, { id: 'question', title: 'Question', titleZh: '提问', sources: [] }] },
      { id: 'J02', slug: 'models', title: 'Models', titleZh: '模型', summary: 'Pick.', behaviors: ['models-and-requests'], steps: [{ id: 'model-picker', title: 'Picker', titleZh: '选择器', sources: [{ test: 'mainHostModelPicker.e2e.mjs', shots: ['narrow-*'] }] }] },
    ]
    const model = await buildAtlas({ out, raw, journeys, commit: 'abc123' })
    const [conversation, models] = model.journeys
    assert.deepEqual(conversation.steps[0].shots.map(shot => [shot.image, shot.caption]), [['img/J03-conversation/reply--conversation--J03-reply-en-desktop-full.png', 'The reply']])
    assert.deepEqual(conversation.steps[1].shots, [])
    const inferred = models.steps[0].shots[0]
    assert.deepEqual([inferred.theme, inferred.device, inferred.inferred, inferred.source], ['dark', 'phone', true, 'packages/webui/test/mainHostModelPicker.e2e.mjs'])
    assert.deepEqual(model.unassigned, [{ file: 'mainHostModelPicker.e2e/unlisted.png', reason: 'no journey step lists it' }])
    for (const shot of [...conversation.steps[0].shots, inferred]) assert.ok(existsSync(join(out, shot.image)), shot.image)
    assert.deepEqual((await readdir(join(out, 'journeys'))).sort(), ['J02-models.html', 'J03-conversation.html'])
    const markdown = await readFile(join(out, 'J03-conversation.md'), 'utf8')
    assert.match(markdown, /## J03\.reply: Reply \/ 回复/)
    assert.match(markdown, /`img\/J03-conversation\/reply--conversation--J03-reply-en-desktop-full\.png` — The reply — en, desktop, full, light/)
    assert.match(await readFile(join(out, 'index.md'), 'utf8'), /- J03\.question/)
    const html = await readFile(join(out, 'journeys/J03-conversation.html'), 'utf8')
    assert.match(html, /src="\.\.\/img\/J03-conversation\/reply--conversation--J03-reply-en-desktop-full\.png"/)
    assert.doesNotMatch(html, /(src|href)="\//, 'only relative links')
  } finally { await rm(root, { recursive: true, force: true }) }
})
