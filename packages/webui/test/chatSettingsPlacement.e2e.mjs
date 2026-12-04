import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const menuEntry = new URL('../src/components/SessionUiSettingsMenu.tsx', import.meta.url).pathname
const timelineEntry = new URL('../src/components/ChatTimeline.tsx', import.meta.url).pathname
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
let browser
let page
let server
let fixtureUrl

async function buildFixtureBundle() {
  const source = `
    import React, { useEffect } from 'react'
    import { createRoot } from 'react-dom/client'
    import SessionUiSettingsMenu from ${JSON.stringify(menuEntry)}
    import ChatTimeline from ${JSON.stringify(timelineEntry)}
    import { useChatPreferences } from ${JSON.stringify(new URL('../src/chatPreferences.ts', import.meta.url).pathname)}

    const messages = [
      { role: 'user', parts: [
        { system: '<foxwarm-message type="channel" channelType="fixture">' },
        { text: 'user first\\n\\nuser second' },
        { system: '<foxwarm-image name="photo.png" node="master" />' },
        { system: '</foxwarm-message>' },
        { inlineDataUnavailable: { mimeType: 'image/png' } },
      ], __meta: { seq: 1 } },
      { role: 'user', parts: [{ system: '<foxwarm-message type="channel">\\n<foxwarm-metadata kind="wrapped" />\\nwrapped first\\n\\nwrapped second\\n</foxwarm-message>' }], __meta: { seq: 2 } },
      { role: 'user', parts: [{ system: '<foxwarm-system kind="time" time="2026-09-06 08:00:00 +0000" />' }, { text: '\\noptimistic first\\n\\n\\noptimistic second\\n' }], __meta: { clientMessageId: 'optimistic-1' } },
      { role: 'user', parts: [{ text: '<foxwarm-system kind="event" type="wait-timeout">\\nold system body\\n</foxwarm-system>' }], __meta: { seq: 3 } },
      { role: 'model', parts: [{ text: 'assistant selection sentinel' }], __meta: { seq: 4 } },
    ]

    function Fixture() {
      const preferences = useChatPreferences()
      const { sendKeyMode, setSendKeyMode, timelineView, setTimelineView, showUsageBadge, setShowUsageBadge, showUserMessageMetadata: showMetadata, setShowUserMessageMetadata: setShowMetadata } = preferences
      useEffect(() => { window.chatSettingsFixture = { ...preferences, showMetadata } }, [preferences, showMetadata])
      return React.createElement('div', { className: 'foxwarm-chat-root', style: { width: '100%', minWidth: 0, overflow: 'hidden' } },
        React.createElement('header', { style: { display: 'flex', justifyContent: 'flex-end', padding: '8px' } },
          React.createElement(SessionUiSettingsMenu, {
            sendKeyMode, onSendKeyModeChange: setSendKeyMode,
            timelineView, onTimelineViewChange: setTimelineView,
            showUsageBadge, onShowUsageBadgeChange: setShowUsageBadge,
            showUserMessageMetadata: showMetadata, onShowUserMessageMetadataChange: setShowMetadata,
            fullWidth: preferences.fullWidth, onFullWidthChange: preferences.setFullWidth,
            onOpenDebugInfo() {},
          })
        ),
        React.createElement('main', null,
          React.createElement(ChatTimeline, {
            sessionId: 'fixture/main', messages, isMobile: window.innerWidth < 768,
            timelineView, showUsageBadge, showUserMessageMetadata: showMetadata,
          })
        )
      )
    }
    createRoot(document.getElementById('root')).render(React.createElement(Fixture))
  `
  const result = await build({
    stdin: { contents: source, resolveDir: new URL('..', import.meta.url).pathname, sourcefile: 'chat-settings-placement-fixture.tsx' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('test') },
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

async function mountFixture(width = 900, timelineView) {
  await page.setViewport({ width, height: 720, isMobile: width < 768, hasTouch: width < 768, deviceScaleFactor: 1 })
  await page.goto(fixtureUrl, { waitUntil: 'load' })
  const renderedChildren = await page.evaluate(() => document.querySelector('#root')?.childElementCount || 0)
  assert.ok(renderedChildren > 0, 'React fixture mounts before querying session preferences')
  await page.waitForSelector('button[aria-label="Open session options"]')
  await page.waitForFunction(() => !!window.chatSettingsFixture)
  if (timelineView) {
    await page.evaluate(view => window.chatSettingsFixture.setTimelineView(view), timelineView)
    await page.waitForFunction(view => window.chatSettingsFixture.timelineView === view, {}, timelineView)
  }
}

async function openMenu() {
  await page.click('button[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-settings-menu]')
}

async function clickMenuLabel(label) {
  await page.evaluate(expected => {
    const buttons = [...document.querySelectorAll('[data-session-ui-settings-menu] button')]
    const button = buttons.find(candidate => candidate.textContent?.trim() === expected)
      || buttons.find(candidate => candidate.textContent?.includes(expected))
    if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing menu button: ${expected}`)
    button.click()
  }, label)
}

before(async () => {
  const assetNames = await readdir(assetsDirectory)
  const cssAsset = assetNames.find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the chat settings browser test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const bundle = await buildFixtureBundle()
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><style>html,body{margin:0;overflow-x:hidden}main{padding:0 16px 16px}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

test('Detailed user metadata defaults hidden while bodies, attachment tags, and old system cards remain visible', async () => {
  await mountFixture(900, 'detailed')
  assert.notEqual(await page.evaluate(() => localStorage.getItem('foxwarm_show_user_message_metadata_v1')), 'true')
  const text = await page.$eval('main', element => element.textContent || '')
  assert.equal(text.includes('<foxwarm-message'), false)
  assert.equal(text.includes('<foxwarm-metadata'), false)
  assert.equal(text.includes('user first'), true)
  assert.equal(text.includes('optimistic first'), true)
  assert.equal(text.includes('<foxwarm-image name="photo.png"'), true)
  assert.equal(text.includes('Image unavailable'), true)
  assert.equal(await page.$$eval('[data-system-message-card]', cards => cards.length), 1)
  assert.equal((await page.$eval('[data-system-message-card]', card => card.textContent || '')).includes('wait-timeout'), true)
})

test('direct, wrapped, and optimistic user text preserves authored blank lines without changing copied text', async () => {
  await mountFixture(900, 'detailed')
  const evidence = await page.evaluate(() => {
    const pres = [...document.querySelectorAll('pre')]
    const find = text => pres.find(pre => pre.textContent?.includes(text))
    const direct = find('user first')
    const wrapped = find('wrapped first')
    const optimistic = find('optimistic first')
    if (!direct || !wrapped || !optimistic) throw new Error('Expected all user text variants')
    const snapshot = pre => ({ text: pre.textContent, height: pre.getBoundingClientRect().height, lineHeight: Number.parseFloat(getComputedStyle(pre).lineHeight) })
    const selection = getSelection()
    const range = document.createRange()
    range.selectNodeContents(optimistic)
    selection.removeAllRanges()
    selection.addRange(range)
    return { direct: snapshot(direct), wrapped: snapshot(wrapped), optimistic: snapshot(optimistic), selected: selection.toString() }
  })
  assert.equal(evidence.direct.text, 'user first\n\nuser second')
  assert.equal(evidence.wrapped.text, 'wrapped first\n\nwrapped second')
  assert.equal(evidence.optimistic.text, '\noptimistic first\n\n\noptimistic second\n')
  assert.equal(evidence.selected, evidence.optimistic.text.slice(0, -1))
  assert.ok(evidence.direct.height >= evidence.direct.lineHeight * 4.8)
  assert.ok(evidence.wrapped.height >= evidence.wrapped.lineHeight * 2.8)
  assert.ok(evidence.optimistic.height >= evidence.optimistic.lineHeight * 3.8)
})

test('visible XML metadata keeps compact line spacing while authored blank lines keep full body spacing', async () => {
  await mountFixture(900, 'detailed')
  await page.evaluate(() => localStorage.setItem('foxwarm_show_user_message_metadata_v1', 'true'))
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => !!window.chatSettingsFixture?.showUserMessageMetadata)
  const geometries = await page.evaluate(() => {
    document.documentElement.setAttribute('data-foxwarm-component-treatment', 'console')
    const measure = () => {
      const pre = [...document.querySelectorAll('pre')].find(candidate => candidate.textContent?.includes('user first'))
      if (!(pre instanceof HTMLElement)) throw new Error('Direct user pre not found')
      const bubble = pre.closest('.foxwarm-user-message-bubble')
      if (!(bubble instanceof HTMLElement)) throw new Error('Direct user bubble not found')
      const textSpans = [...pre.querySelectorAll('span')]
      const findTextSpan = text => textSpans.find(span => span.childNodes.length === 1 && span.textContent === text)
      const firstSpan = findTextSpan('user first')
      const first = firstSpan?.getBoundingClientRect()
      const second = findTextSpan('user second')?.getBoundingClientRect()
      const metadata = [...bubble.querySelectorAll('.foxwarm-lightweight-metadata-line')]
        .map(span => ({ text: span.textContent || '', top: span.getBoundingClientRect().top, height: span.getBoundingClientRect().height }))
        .filter(item => item.text.includes('<foxwarm-message') || item.text.includes('<foxwarm-image') || item.text.includes('</foxwarm-message>'))
      const wrappedPre = [...document.querySelectorAll('pre')].find(candidate => candidate.textContent?.includes('wrapped first'))
      const wrappedMetadata = [...(wrappedPre?.querySelectorAll('.foxwarm-lightweight-metadata-line') || [])]
        .slice(0, 2)
        .map(span => ({ top: span.getBoundingClientRect().top, height: span.getBoundingClientRect().height }))
      return { firstTop: first?.top, secondTop: second?.top, bodyLineHeight: Number.parseFloat(getComputedStyle(firstSpan).lineHeight), metadata, wrappedMetadata }
    }
    document.documentElement.classList.remove('dark')
    const light = measure()
    document.documentElement.classList.add('dark')
    const dark = measure()
    return { light, dark }
  })
  for (const geometry of [geometries.light, geometries.dark]) {
    assert.equal(geometry.metadata.length, 3)
    assert.ok(geometry.firstTop - geometry.metadata[0].top > 0 && geometry.firstTop - geometry.metadata[0].top < geometry.bodyLineHeight * 0.8, JSON.stringify(geometry))
    assert.ok(geometry.metadata[2].top - geometry.metadata[1].top > 0 && geometry.metadata[2].top - geometry.metadata[1].top < geometry.bodyLineHeight * 0.8, JSON.stringify(geometry))
    assert.ok(geometry.metadata[1].top - geometry.secondTop > 0 && geometry.metadata[1].top - geometry.secondTop < geometry.bodyLineHeight * 1.1, JSON.stringify(geometry))
    assert.ok(geometry.secondTop - geometry.firstTop >= geometry.bodyLineHeight * 1.8, JSON.stringify(geometry))
    assert.ok(geometry.metadata.every(item => item.height < geometry.bodyLineHeight * 0.8), JSON.stringify(geometry))
    assert.equal(geometry.wrappedMetadata.length, 2)
    assert.ok(geometry.wrappedMetadata[1].top - geometry.wrappedMetadata[0].top < geometry.bodyLineHeight * 0.8, JSON.stringify(geometry))
  }
})

test('session menu owns Input and Chat settings and persists the metadata toggle', async () => {
  await mountFixture()
  await page.evaluate(() => localStorage.setItem('foxwarm_show_user_message_metadata_v1', 'false'))
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => window.chatSettingsFixture?.showUserMessageMetadata === false)
  await openMenu()
  const menuText = await page.$eval('[data-session-ui-settings-menu]', menu => menu.textContent || '')
  for (const label of ['Input', 'Chat', 'Timeline view', 'Detailed', 'Grouped', 'Conversation', 'Full width', 'Show usage badges', 'Show minimap', 'Show user message metadata', 'Advanced', 'Debug info']) {
    assert.equal(menuText.includes(label), true, `${label} is present`)
  }
  // Rarely used entries stay reachable under a collapsed Advanced group.
  assert.equal(await page.$eval('[data-session-ui-advanced]', details => details.open), false)
  await page.evaluate(() => {
    const textNode = [...document.querySelectorAll('.foxwarm-assistant-message-markdown *')]
      .flatMap(element => [...element.childNodes])
      .find(node => node.nodeType === Node.TEXT_NODE && node.textContent?.includes('assistant selection sentinel'))
    if (!textNode) throw new Error('Assistant sentinel text was not rendered')
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    window.selectedSentinelNode = textNode
  })
  await clickMenuLabel('Show user message metadata')
  await page.waitForFunction(() => localStorage.getItem('foxwarm_show_user_message_metadata_v1') === 'true')
  assert.deepEqual(await page.evaluate(() => ({
    text: getSelection()?.toString(),
    sameNode: window.selectedSentinelNode?.isConnected && getSelection()?.anchorNode === window.selectedSentinelNode,
  })), { text: 'assistant selection sentinel', sameNode: true })
  const enabledText = await page.$eval('main', element => element.textContent || '')
  assert.equal(enabledText.includes('<foxwarm-message type="channel">'), true)
  assert.equal(enabledText.includes('user first\n\nuser second'), true)
  assert.equal(enabledText.includes('optimistic first\n\n\noptimistic second'), true)
  assert.equal((await page.$eval('main', element => element.textContent || '')).includes('<foxwarm-system kind="time"'), true)
  await clickMenuLabel('Enter')
  await page.waitForFunction(() => localStorage.getItem('foxwarm_send_key_mode_v1') === 'enter')
  await clickMenuLabel('Grouped')
  await page.waitForFunction(() => localStorage.getItem('foxwarm_timeline_view_v1') === 'grouped')
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => !!window.chatSettingsFixture?.showMetadata)
  assert.equal((await page.$eval('main', element => element.textContent || '')).includes('<foxwarm-message type="channel">'), true)
})

test('session menu preserves the minimap re-enable invariant and fits mobile', async () => {
  await mountFixture(390)
  await page.evaluate(() => {
    localStorage.setItem('foxwarm.contextScrollbar.showScrollbar', 'false')
    localStorage.setItem('foxwarm.contextScrollbar.showMinimap', 'false')
  })
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => !!window.chatSettingsFixture)
  await openMenu()
  const geometry = await page.$eval('[data-session-ui-settings-menu]', menu => {
    const rect = menu.getBoundingClientRect()
    return { left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth }
  })
  assert.ok(geometry.left >= 7.5)
  assert.ok(geometry.right <= geometry.viewport - 7.5)
  // Conversation offers its turn scrollbar instead of the minimap; the stored pair still normalizes.
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-session-ui-settings-menu] button')].some(button => button.textContent?.includes('Show minimap'))), false)
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-session-ui-settings-menu] button')].find(button => button.textContent?.includes('Show turn scrollbar'))?.getAttribute('aria-checked')), 'true')
  assert.deepEqual(await page.evaluate(() => ({ scrollbar: localStorage.getItem('foxwarm.contextScrollbar.showScrollbar'), minimap: localStorage.getItem('foxwarm.contextScrollbar.showMinimap') })), { scrollbar: 'false', minimap: 'true' })
})

test('session menu clamps inside a narrow left split pane instead of clipping past its edge', async () => {
  await mountFixture(1000)
  await page.$eval('.foxwarm-chat-root', root => {
    root.style.width = '210px'
  })
  await openMenu()
  const geometry = await page.evaluate(() => {
    const root = document.querySelector('.foxwarm-chat-root').getBoundingClientRect()
    const menu = document.querySelector('[data-session-ui-settings-menu]').getBoundingClientRect()
    return { rootLeft: root.left, rootRight: root.right, menuLeft: menu.left, menuRight: menu.right, menuWidth: menu.width }
  })
  assert.ok(geometry.menuLeft >= geometry.rootLeft + 7.5)
  assert.ok(geometry.menuRight <= geometry.rootRight - 7.5)
  assert.ok(geometry.menuWidth <= 194.5)
})

test('outer and embedded Chat roots synchronize all relocated preferences in both directions', async () => {
  await mountFixture()
  await page.evaluate(() => {
    for (const key of ['foxwarm_send_key_mode_v1', 'foxwarm_group_tools_v1', 'foxwarm_timeline_view_v1', 'foxwarm_mobile_timeline_view_v1', 'foxwarm_show_usage_badge_v1', 'foxwarm_show_user_message_metadata_v1']) localStorage.removeItem(key)
  })
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => !!window.chatSettingsFixture)
  await page.evaluate(src => {
    const iframe = document.createElement('iframe')
    iframe.id = 'embedded-preferences'
    iframe.src = src
    iframe.style.cssText = 'width:420px;height:640px;border:0'
    document.body.appendChild(iframe)
  }, fixtureUrl)
  const embeddedFrame = await page.waitForFrame(frame => frame.parentFrame() === page.mainFrame() && frame.url().startsWith(fixtureUrl))
  await embeddedFrame.waitForFunction(() => !!window.chatSettingsFixture)

  await openMenu()
  await clickMenuLabel('Enter')
  await clickMenuLabel('Grouped')
  await embeddedFrame.waitForFunction(() => window.chatSettingsFixture?.sendKeyMode === 'enter' && window.chatSettingsFixture?.timelineView === 'conversation')

  await embeddedFrame.$eval('button[aria-label="Open session options"]', button => button.click())
  await embeddedFrame.waitForSelector('[data-session-ui-settings-menu]')
  await embeddedFrame.evaluate(() => {
    const buttons = [...document.querySelectorAll('[data-session-ui-settings-menu] button')]
    for (const label of ['Full width', 'Show usage badges', 'Show user message metadata']) {
      const button = buttons.find(candidate => candidate.textContent?.trim() === label)
      if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing embedded menu button: ${label}`)
      button.click()
    }
  })
  await page.waitForFunction(() => window.chatSettingsFixture?.fullWidth === false && window.chatSettingsFixture?.showUsageBadge === false && window.chatSettingsFixture?.showUserMessageMetadata === true)
  assert.deepEqual(await page.evaluate(() => ({
    sendKeyMode: window.chatSettingsFixture.sendKeyMode,
    timelineView: window.chatSettingsFixture.timelineView,
    fullWidth: window.chatSettingsFixture.fullWidth,
    showUsageBadge: window.chatSettingsFixture.showUsageBadge,
    showUserMessageMetadata: window.chatSettingsFixture.showUserMessageMetadata,
  })), { sendKeyMode: 'enter', timelineView: 'grouped', fullWidth: false, showUsageBadge: false, showUserMessageMetadata: true })
})
