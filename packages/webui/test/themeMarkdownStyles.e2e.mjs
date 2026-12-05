import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import puppeteer from 'puppeteer-core'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-theme-markdown-test-'))
const themeBundle = path.join(tempDir, 'theme.mjs')
await esbuild.build({
  entryPoints: [path.join(__dirname, '../src/theme/index.ts')],
  outfile: themeBundle,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
const themeSystem = await import(pathToFileURL(themeBundle).href)

let browser
let page

const fixtureMarkup = `
  <main>
    <section id="message-reasoning">
      <div class="foxwarm-markdown foxwarm-reasoning-body prose max-w-none prose-slate dark:prose-invert">
        <p>Inline <code>message_inline()</code></p>
        <pre><code class="language-js">const message = true;</code></pre>
      </div>
    </section>
    <section id="processing-reasoning">
      <div class="foxwarm-markdown foxwarm-reasoning-body prose max-w-none prose-blue dark:prose-invert">
        <p>Inline <code>processing_inline()</code></p>
        <pre><code class="language-js">const processing = true;</code></pre>
      </div>
    </section>
    <section id="context-block">
      <div class="foxwarm-markdown prose max-w-none prose-slate dark:prose-invert">
        <p>Inline <code>context_inline()</code></p>
        <pre><code class="language-js">const contextBlock = true;</code></pre>
      </div>
    </section>
    <section id="assistant-markdown" class="foxwarm-assistant-message-markdown" style="background: var(--foxwarm-color-assistant-surface)">
      <div class="foxwarm-markdown prose prose-sm dark:prose-invert max-w-none prose-pre:bg-fw-assistant-code-surface prose-pre:text-fw-assistant-code-text">
        <p>Inline <code>assistant_inline()</code></p>
        <pre><code class="language-js">const assistant = true;</code></pre>
      </div>
    </section>
    <section id="user-answer" style="background: var(--foxwarm-color-user-surface); padding: 8px">
      <div class="foxwarm-markdown prose prose-sm dark:prose-invert max-w-none foxwarm-question-user-content text-fw-user-text" style="--tw-prose-body: var(--foxwarm-color-user-text); --tw-prose-code: var(--foxwarm-color-user-text)">
        <p>Answer <code>user_inline()</code></p>
      </div>
    </section>
  </main>
`

const parseRgb = (value) => {
  const match = value.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/)
  assert.ok(match, `expected an rgb color, received ${value}`)
  return match.slice(1, 4).map(Number)
}

const relativeLuminance = (value) => {
  const channels = parseRgb(value).map(channel => {
    const normalized = channel / 255
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

const contrastRatio = (foreground, background) => {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background))
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background))
  return (lighter + 0.05) / (darker + 0.05)
}

async function applyTheme({ style = 'default', dark = false }) {
  const manifest = style === '550a'
    ? themeSystem.THEME_550A
    : style === '550a-mono'
      ? themeSystem.THEME_550A_MONO
      : themeSystem.DEFAULT_THEME
  const variant = manifest.variants[dark ? 'dark' : 'light']
  const variables = themeSystem.themeVariantCssVariables(variant)
  if (variant.componentTreatment === 'console') {
    variables['--foxwarm-console-text-bright'] = variant.colors.textStrong
    variables['--foxwarm-console-input'] = variant.colors.input
  }
  await page.evaluate(({ style, dark, variables }) => {
    for (const [name, value] of Object.entries(variables)) document.documentElement.style.setProperty(name, value)
    document.documentElement.classList.toggle('dark', dark)
    if (style === '550a' || style === '550a-mono') {
      document.documentElement.setAttribute('data-foxwarm-component-treatment', 'console')
    } else {
      document.documentElement.removeAttribute('data-foxwarm-component-treatment')
    }
  }, { style, dark, variables })
}

async function readComputedStyles() {
  return page.evaluate(() => {
    const readSection = (id) => {
      const markdown = document.querySelector(`#${id} .foxwarm-markdown`)
      const inlineCode = markdown.querySelector('p code')
      const pre = markdown.querySelector('pre')
      const blockCode = markdown.querySelector('pre code')
      const styleOf = element => {
        const style = getComputedStyle(element)
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          before: getComputedStyle(element, '::before').content,
          after: getComputedStyle(element, '::after').content,
        }
      }
      const markdownStyle = getComputedStyle(markdown)
      return {
        inlineCode: styleOf(inlineCode),
        pre: styleOf(pre),
        blockCode: styleOf(blockCode),
        prosePreCode: markdownStyle.getPropertyValue('--tw-prose-pre-code').trim(),
        prosePreBackground: markdownStyle.getPropertyValue('--tw-prose-pre-bg').trim(),
      }
    }

    const rootStyle = getComputedStyle(document.documentElement)
    return {
      theme: {
        textBright: rootStyle.getPropertyValue('--foxwarm-console-text-bright').trim(),
        input: rootStyle.getPropertyValue('--foxwarm-console-input').trim(),
      },
      message: readSection('message-reasoning'),
      processing: readSection('processing-reasoning'),
      contextBlock: readSection('context-block'),
      assistant: readSection('assistant-markdown'),
    }
  })
}

function assertReadable550aBlock(sample, expectedForeground, expectedBackground) {
  assert.equal(sample.prosePreCode, expectedForeground)
  assert.equal(sample.prosePreBackground, expectedBackground)
  assert.equal(sample.pre.color, sample.blockCode.color)
  assert.equal(sample.pre.backgroundColor, sample.blockCode.backgroundColor)
  assert.ok(
    contrastRatio(sample.blockCode.color, sample.blockCode.backgroundColor) >= 4.5,
    `expected readable block code, received ${sample.blockCode.color} on ${sample.blockCode.backgroundColor}`,
  )
}

// Rendered colors: the inline-code fill (left padding) and the background just before the element.
async function sampleInlineCode(sectionIds) {
  const boxes = await page.evaluate(ids => ids.map(id => {
    const code = document.querySelector(`#${id} p code`)
    const rect = code.getBoundingClientRect()
    return { id, x: rect.x, y: rect.y + rect.height / 2, color: getComputedStyle(code).color }
  }), sectionIds)
  const png = await page.screenshot({ encoding: 'base64' })
  return page.evaluate(async ({ png, boxes }) => {
    const image = new Image()
    image.src = `data:image/png;base64,${png}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    const pixel = (x, y) => `rgb(${[...context.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3)].join(', ')})`
    return Object.fromEntries(boxes.map(box => [box.id, { color: box.color, fill: pixel(box.x + 1, box.y), outside: pixel(box.x - 3, box.y) }]))
  }, { png, boxes })
}

const colorDistance = (first, second) => parseRgb(first).reduce((sum, channel, index) => sum + Math.abs(channel - parseRgb(second)[index]), 0)

before(async () => {
  const assetNames = await readdir(assetsDirectory)
  const cssAsset = assetNames.find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the theme style browser test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')

  browser = await puppeteer.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })
  page = await browser.newPage()
  await page.setContent(fixtureMarkup)
  await page.addStyleTag({ content: css })
})

after(async () => {
  await browser?.close()
  await rm(tempDir, { recursive: true, force: true })
})

test('550A light pairs fenced-code foreground and background across Markdown surfaces', async () => {
  await applyTheme({ style: '550a', dark: false })
  const styles = await readComputedStyles()

  assert.equal(styles.theme.textBright, '#222222')
  assert.equal(styles.theme.input, '#fafaf8')
  for (const sample of [styles.message, styles.processing, styles.contextBlock]) {
    assertReadable550aBlock(sample, styles.theme.textBright, styles.theme.input)
    assert.equal(sample.inlineCode.color, 'rgb(34, 34, 34)')
    assert.equal(sample.inlineCode.backgroundColor, 'rgb(250, 250, 248)')
  }

  assert.equal(styles.assistant.pre.color, 'rgb(17, 24, 39)')
  assert.equal(styles.assistant.pre.backgroundColor, 'rgb(250, 250, 248)')
})

test('550A dark pairs fenced-code foreground and background across Markdown surfaces', async () => {
  await applyTheme({ style: '550a', dark: true })
  const styles = await readComputedStyles()

  assert.equal(styles.theme.textBright, '#cccccc')
  assert.equal(styles.theme.input, '#0a0a0a')
  for (const sample of [styles.message, styles.processing, styles.contextBlock]) {
    assertReadable550aBlock(sample, styles.theme.textBright, styles.theme.input)
    assert.equal(sample.inlineCode.color, 'rgb(204, 204, 204)')
    assert.equal(sample.inlineCode.backgroundColor, 'rgb(10, 10, 10)')
  }

  assert.equal(styles.assistant.pre.color, 'rgb(243, 244, 246)')
  assert.equal(styles.assistant.pre.backgroundColor, 'rgb(10, 10, 10)')
})

test('550A Mono retains the redesigned light and dark Markdown code pairings', async () => {
  await applyTheme({ style: '550a-mono', dark: false })
  const light = await readComputedStyles()
  assert.equal(light.theme.textBright, '#191e1c')
  assert.equal(light.theme.input, '#e5e8e6')
  for (const sample of [light.message, light.processing, light.contextBlock]) {
    assertReadable550aBlock(sample, light.theme.textBright, light.theme.input)
  }
  assert.deepEqual(
    [light.assistant.pre.color, light.assistant.pre.backgroundColor],
    ['rgb(23, 33, 30)', 'rgb(229, 232, 230)'],
  )

  await applyTheme({ style: '550a-mono', dark: true })
  const dark = await readComputedStyles()
  assert.equal(dark.theme.textBright, '#e3e7e5')
  assert.equal(dark.theme.input, '#141716')
  for (const sample of [dark.message, dark.processing, dark.contextBlock]) {
    assertReadable550aBlock(sample, dark.theme.textBright, dark.theme.input)
  }
  assert.deepEqual(
    [dark.assistant.pre.color, dark.assistant.pre.backgroundColor],
    ['rgb(219, 226, 222)', 'rgb(20, 23, 22)'],
  )
})

test('inline code has no generated backticks and keeps its own surface in assistant replies', async () => {
  for (const style of ['default', '550a', '550a-mono']) {
    for (const dark of [false, true]) {
      await applyTheme({ style, dark })
      const styles = await readComputedStyles()
      for (const [surface, sample] of Object.entries({ message: styles.message, processing: styles.processing, contextBlock: styles.contextBlock, assistant: styles.assistant })) {
        assert.deepEqual([sample.inlineCode.before, sample.inlineCode.after], ['none', 'none'], `${style} ${dark ? 'dark' : 'light'} ${surface}`)
      }
      const { backgroundColor } = styles.assistant.inlineCode
      assert.ok(!/^rgba\(0, 0, 0, 0\)$|^transparent$/.test(backgroundColor), `${style} ${dark ? 'dark' : 'light'} assistant inline code needs a surface, received ${backgroundColor}`)
    }
  }
})

test('inline code fill stays visible on every Markdown surface, and readable in user-bubble answers', async () => {
  for (const style of ['default', '550a', '550a-mono']) {
    for (const dark of [false, true]) {
      await applyTheme({ style, dark })
      const samples = await sampleInlineCode(['message-reasoning', 'context-block', 'assistant-markdown', 'user-answer'])
      for (const [surface, sample] of Object.entries(samples)) {
        const label = `${style} ${dark ? 'dark' : 'light'} ${surface}`
        assert.ok(colorDistance(sample.fill, sample.outside) >= 15, `${label}: inline code fill ${sample.fill} is indistinguishable from ${sample.outside}`)
      }
      const answer = samples['user-answer']
      assert.ok(contrastRatio(answer.color, answer.fill) >= 3, `${style} ${dark ? 'dark' : 'light'} user-bubble inline code: ${answer.color} on ${answer.fill}`)
    }
  }
})

test('default light and dark retain their Typography and assistant code-block rules', async () => {
  await applyTheme({ style: 'default', dark: false })
  const light = await readComputedStyles()
  assert.deepEqual(
    [light.message.pre.color, light.message.pre.backgroundColor],
    ['rgb(226, 232, 240)', 'rgb(30, 41, 59)'],
  )
  assert.deepEqual(
    [light.processing.pre.color, light.processing.pre.backgroundColor],
    ['rgb(229, 231, 235)', 'rgb(31, 41, 55)'],
  )
  assert.deepEqual(
    [light.contextBlock.pre.color, light.contextBlock.pre.backgroundColor],
    ['rgb(226, 232, 240)', 'rgb(30, 41, 59)'],
  )
  assert.deepEqual(
    [light.assistant.pre.color, light.assistant.pre.backgroundColor],
    ['rgb(17, 24, 39)', 'rgb(243, 244, 246)'],
  )

  await applyTheme({ style: 'default', dark: true })
  const dark = await readComputedStyles()
  assert.deepEqual(
    [dark.message.pre.color, dark.message.pre.backgroundColor],
    ['rgb(203, 213, 225)', 'rgba(0, 0, 0, 0.5)'],
  )
  assert.deepEqual(
    [dark.processing.pre.color, dark.processing.pre.backgroundColor],
    ['rgb(209, 213, 219)', 'rgba(0, 0, 0, 0.5)'],
  )
  assert.deepEqual(
    [dark.contextBlock.pre.color, dark.contextBlock.pre.backgroundColor],
    ['rgb(203, 213, 225)', 'rgba(0, 0, 0, 0.5)'],
  )
  assert.deepEqual(
    [dark.assistant.pre.color, dark.assistant.pre.backgroundColor],
    ['rgb(243, 244, 246)', 'rgb(17, 24, 39)'],
  )
})