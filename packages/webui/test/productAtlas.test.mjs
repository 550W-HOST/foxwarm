// The product screenshot switch and the atlas generator's placement and output, without a
// browser: a stand-in page writes a minimal PNG.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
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

// The atlas runs the tours a selected journey lists, so a tour that shoots a step must be listed.
test('every step a tour shoots lists that tour', async () => {
  const journeys = await loadJourneys()
  const tours = new Map(journeys.flatMap(journey => journey.steps.map(step => [`${journey.id}.${step.id}`, (step.sources || []).filter(source => source.tour).map(source => source.tour)])))
  const dir = fileURLToPath(new URL('../atlas/tours/', import.meta.url))
  const missing = []
  for (const file of readdirSync(dir).filter(name => name.endsWith('.mjs'))) {
    const tour = file.replace(/\.mjs$/, '')
    for (const [, journey, step] of readFileSync(join(dir, file), 'utf8').matchAll(/journey: '(J\d\d)', step: '([a-z0-9-]+)'/g)) {
      if (!tours.get(`${journey}.${step}`)?.includes(tour)) missing.push(`${journey}.${step} (${tour})`)
    }
  }
  assert.deepEqual(missing, [])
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
    await writeFile(join(raw, 'mainHostModelPicker.e2e/topic-menu.png'), png(800, 600))
    await writeFile(join(raw, 'mainHostModelPicker.e2e/unlisted.png'), png(10, 10))
    const journeys = [
      { id: 'J03', slug: 'conversation', title: 'Conversation', titleZh: '对话', summary: 'Talk.', behaviors: ['messages-and-turns'], steps: [{ id: 'reply', title: 'Reply', titleZh: '回复', sources: [{ tour: 'conversation' }] }, { id: 'question', title: 'Question', titleZh: '提问', sources: [] }] },
      { id: 'J02', slug: 'models', title: 'Models', titleZh: '模型', summary: 'Pick.', behaviors: ['models-and-requests'], steps: [{ id: 'model-picker', title: 'Picker', titleZh: '选择器', sources: [{ test: 'mainHostModelPicker.e2e.mjs', shots: ['narrow-*'] }, { test: 'mainHostModelPicker.e2e.mjs', shots: ['topic-*'], mode: 'simple' }] }] },
    ]
    const model = await buildAtlas({ out, raw, journeys, commit: 'abc123' })
    const [conversation, models] = model.journeys
    assert.deepEqual(conversation.steps[0].shots.map(shot => [shot.image, shot.caption]), [['img/J03-conversation/reply--conversation--J03-reply-en-desktop-full.png', 'The reply']])
    assert.deepEqual(conversation.steps[1].shots, [])
    const [inferred, simple] = models.steps[0].shots
    assert.deepEqual([inferred.theme, inferred.device, inferred.mode, inferred.inferred, inferred.source], ['dark', 'phone', 'full', true, 'packages/webui/test/mainHostModelPicker.e2e.mjs'])
    // The viewport of a test screenshot is unknown; its image size is kept apart.
    assert.deepEqual([inferred.viewport, inferred.imageSize], [undefined, { width: 390, height: 700 }])
    assert.equal(simple.mode, 'simple')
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

const generator = fileURLToPath(new URL('../atlas/generate.mjs', import.meta.url))
const generate = (...args) => spawnSync(process.execPath, [generator, '--journeys', 'J09', ...args], { encoding: 'utf8' })

test('the generator refuses directories it would destroy or render from nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fw-atlas-dirs-'))
  try {
    const shot = join(root, 'raw/setupPlatformModels.e2e/usage-platform-week-en-light.png')
    await mkdir(join(root, 'raw/setupPlatformModels.e2e'), { recursive: true })
    await writeFile(shot, png(1440, 900))
    // Overlapping directories: nothing is deleted.
    let result = generate('--render-only', '--out', root, '--raw', join(root, 'raw'))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /neither inside the other/)
    assert.ok(existsSync(shot))
    // A directory with other files isn't replaced.
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes/keep.txt'), 'mine')
    result = generate('--render-only', '--out', join(root, 'notes'), '--raw', join(root, 'raw'))
    assert.match(result.stderr, /has other files/)
    assert.ok(existsSync(join(root, 'notes/keep.txt')))
    // A missing raw directory leaves an earlier atlas alone.
    const out = join(root, 'atlas')
    assert.equal(generate('--render-only', '--out', out, '--raw', join(root, 'raw')).status, 0)
    result = generate('--render-only', '--out', out, '--raw', join(root, 'missing'))
    assert.match(result.stderr, /doesn't exist/)
    assert.equal(JSON.parse(await readFile(join(out, 'atlas.json'), 'utf8')).journeys[0].steps.find(step => step.id === 'platform-budget').shots.length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a re-render keeps the commit the screenshots were taken at', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fw-atlas-commit-'))
  try {
    const raw = join(root, 'raw'), out = join(root, 'out')
    await mkdir(join(raw, 'setupPlatformModels.e2e'), { recursive: true })
    await writeFile(join(raw, 'setupPlatformModels.e2e/usage-platform-week-en-light.png'), png(1440, 900))
    const commitOf = async () => {
      assert.equal(generate('--render-only', '--out', out, '--raw', raw).status, 0)
      const model = JSON.parse(await readFile(join(out, 'atlas.json'), 'utf8'))
      return [model.commit, model.journeys[0].steps.find(step => step.id === 'platform-budget').shots[0].commit, (await readFile(join(out, 'index.md'), 'utf8')).match(/from commit (\S+)\./)[1]]
    }
    assert.deepEqual(await commitOf(), ['', '', 'unknown'])
    await mkdir(join(raw, '_logs'))
    await writeFile(join(raw, '_logs/run.json'), JSON.stringify({ commit: '0123456789abcdef', results: [] }))
    assert.deepEqual(await commitOf(), ['0123456789abcdef', '0123456789abcdef', '0123456789'])
  } finally { await rm(root, { recursive: true, force: true }) }
})
