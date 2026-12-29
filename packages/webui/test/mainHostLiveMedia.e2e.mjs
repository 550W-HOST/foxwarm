import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createLiveFixture } from './liveCallFixture.mjs'
import { until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'

// Use real peers and RTP tracks; only the capture devices and remote service are synthetic.
function installDevices() {
  const Native = window.RTCPeerConnection
  const capabilities = RTCRtpSender.getCapabilities.bind(RTCRtpSender)
  RTCRtpSender.getCapabilities = kind => window.noVideo && kind === 'video' ? { codecs: [] } : capabilities(kind)
  window.RTCPeerConnection = class extends Native {
    constructor(config) { super(config); window.local = this }
    get iceGatheringState() { return window.stalled ? 'gathering' : super.iceGatheringState }
    get localDescription() {
      const description = super.localDescription
      return description && window.noCandidates ? { sdp: description.sdp.replace(/^a=candidate:.*$/gm, '') } : description
    }
  }
  const audio = () => {
    const ctx = new AudioContext(), dst = ctx.createMediaStreamDestination(), tone = ctx.createOscillator()
    tone.connect(dst); tone.start(); void ctx.resume()
    return dst.stream
  }
  window.captures = []
  const picture = source => {
    const canvas = document.createElement('canvas'), g = canvas.getContext('2d')
    canvas.width = 640; canvas.height = 360
    const stream = canvas.captureStream(10), track = stream.getVideoTracks()[0]
    const timer = setInterval(() => {
      if (track.readyState === 'ended') { clearInterval(timer); return }
      g.fillStyle = source === 'camera' ? 'blue' : 'green'; g.fillRect(0, 0, 640, 360)
      g.fillStyle = 'white'; g.fillRect(Date.now() / 8 % 580, 80, 60, 60)
    }, 100)
    captures.push(track); return stream
  }
  navigator.mediaDevices.getUserMedia = async constraints => {
    if (constraints.video) {
      if (captures.some(t => t.readyState === 'live')) throw new DOMException('Device busy', 'NotReadableError')
      const facing = constraints.video.facingMode
      ;(window.cameraRequests ??= []).push(facing.exact ?? facing.ideal)
      if (window.failCamera > 0) { window.failCamera--; throw new DOMException('Camera lost', 'NotReadableError') }
      return picture('camera')
    }
    if (window.deny) throw new DOMException('Denied', 'NotAllowedError')
    const stream = audio(); window.mic = stream.getAudioTracks()[0]; return stream
  }
  navigator.mediaDevices.getDisplayMedia = async constraints => {
    if (constraints.audio !== false) throw Error('Unexpected shared audio')
    if (window.cancelPicker) throw new DOMException('Cancelled', 'NotAllowedError')
    return picture('screen')
  }
  window.answer = async sdp => {
    const rtc = window.remote = new Native()
    rtc.ondatachannel = e => { window.channel = e.channel }
    await rtc.setRemoteDescription({ type: 'offer', sdp })
    rtc.addTrack(audio().getAudioTracks()[0])
    await rtc.setLocalDescription(await rtc.createAnswer())
    if (rtc.iceGatheringState !== 'complete') await new Promise(resolve => {
      rtc.onicegatheringstatechange = () => { if (rtc.iceGatheringState === 'complete') resolve() }
    })
    return rtc.localDescription.sdp
  }
  window.receiving = async (pc, kind) => [...(await pc.getStats()).values()].some(
    stat => stat.type === 'inbound-rtp' && stat.kind === kind && (kind === 'video' ? stat.framesDecoded : stat.bytesReceived) > 0)
}

const errors = []
const options = {
  // Both peers run locally. The isolated fixture network has no multicast DNS.
  prefix: '/nested/chat', chromeArgs: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  onPage(page) { page.on('pageerror', error => errors.push(String(error))); void page.evaluateOnNewDocument(installDevices) },
}
const { host, peer, sessionId, offers, requests, failures, cleanup } = await createLiveFixture(options)
let page
try {
  page = await host.openApp()
  page.setDefaultTimeout(12000)
  peer.answer = sdp => page.evaluate(sdp => window.answer(sdp), sdp)
  const screenshot = name => process.env.FOXWARM_E2E_SCREENSHOT_DIR && page.screenshot({ path: join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, name + '.png'), captureBeyondViewport: false })
  const wait = selector => page.waitForSelector(selector, { visible: true })
  const press = async selector => { await wait(selector); await page.click(selector) }
  const dial = async (locale = 'en') => {
    const copy = await catalog('composer', locale)
    await page.locator('[data-live-dial]:enabled').click()
    await wait('[data-confirm-dialog-confirm]')
    const consent = copy.text('composer.live.consent', { service: '127.0.0.1', model: 'gpt-live-1.2' })
    assert((await page.$eval('body', body => body.innerText)).includes(consent))
    await page.click('[data-confirm-dialog-confirm]')
  }
  const connected = '[data-live-state=connected]'
  const go = id => page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await go(sessionId)
  await press('.cm-content[contenteditable=true]'); await page.keyboard.type('Preserve this draft')
  await page.evaluate(() => { window.deny = true })
  await dial(); await wait('[data-live-state=error]')
  assert.equal(offers.length, 0)
  await page.evaluate(() => { window.deny = false; window.noCandidates = true })
  await dial(); await wait('[data-live-state=error]')
  assert.equal(offers.length, 0)
  // Gathering never reports completion; the browser must still use the host candidates.
  await page.evaluate(() => { window.noCandidates = false; window.stalled = true })
  await dial(); await wait(connected)
  assert.match(offers[0].transport.sdp, /^a=candidate:/m)
  // The panel names the Session, not its ID, and follows a rename.
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/name`, { name: 'Release call' })).status, 200)
  await page.waitForFunction(() => document.querySelector('[data-live-state=connected] button[data-tooltip-detail="Open Release call"]')?.textContent === 'Release call')
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/name`, { name: 'call' })).status, 200)
  await page.evaluate(() => { window.stalled = false })
  await page.waitForFunction(async () => await receiving(remote, 'audio') && await receiving(local, 'audio'))
  assert.match(await page.$eval('.cm-content[contenteditable=true]', e => e.textContent), /Preserve this draft/)
  assert.equal(await page.evaluate(() => captures.length), 0)
  const secondTab = await page.browser().newPage()
  await secondTab.evaluateOnNewDocument(installDevices)
  await secondTab.goto(options.publicRoot)
  await waitForWebUiReady(secondTab)
  await secondTab.waitForFunction(() => !!window.foxwarmTest?.switchToSession)
  await secondTab.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await secondTab.waitForSelector('[data-live-dial]'); await secondTab.click('[data-live-dial]')
  await secondTab.waitForSelector('[data-confirm-dialog-confirm]'); await secondTab.click('[data-confirm-dialog-confirm]')
  await secondTab.waitForSelector('[data-live-state=error]')
  assert.equal(await secondTab.evaluate(() => !!window.mic), false)
  assert.equal(offers.length, 1)
  await secondTab.close(); await page.bringToFront()
  assert.match(offers[0].transport.sdp, /m=video/)
  await press('[data-live-mic]'); assert.equal(await page.evaluate(() => mic.enabled), false)
  await press('[data-live-mic]'); assert.equal(await page.evaluate(() => mic.enabled), true)
  await press('[data-live-camera]'); await wait('[data-live-source=camera]')
  await page.waitForFunction(() => receiving(remote, 'video'))
  await page.evaluate(() => { window.cancelPicker = true })
  await press('[data-live-screen]')
  await wait('[data-live-screen]:enabled')
  assert.equal(await page.evaluate(() => captures[0].readyState), 'live')
  await page.evaluate(() => {
    window.cancelPicker = false
    const sender = local.getSenders().find(s => s.track?.kind === 'video')
    const replace = sender.replaceTrack.bind(sender)
    sender.replaceTrack = async () => { sender.replaceTrack = replace; throw Error('failed switch') }
  })
  await press('[data-live-screen]'); await wait('[data-live-screen]:enabled')
  await page.waitForFunction(() => captures[1]?.readyState === 'ended' && captures[0].readyState === 'live')
  await press('[data-live-screen]'); await wait('[data-live-source=screen]')
  assert.equal(await page.evaluate(() => captures[0].readyState), 'ended')
  await press('[data-live-expand]'); await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  const finish = peer.respond
  peer.respond = (_, index) => index === 1 ? [{ type: 'function_call', name: 'ctl', call_id: 'screen', arguments: JSON.stringify({ command: 'live frame' }) }] : finish()
  peer.input(' Check the screen.', 1000); peer.delegate('view', 1200)
  await peer.report('view')
  assert.match(JSON.stringify(requests[1].input), /input_image/)
  assert.match(await page.$eval('[data-live-captions]', e => e.textContent), /Check the screen/)
  await screenshot('live-screen')
  await page.evaluate(() => { const track = captures.at(-1); track.stop(); track.dispatchEvent(new Event('ended')) })
  await page.waitForFunction(() => !document.querySelector('[data-live-source]') && local.getSenders().every(s => s.track?.kind !== 'video'))
  const second = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'elsewhere' })).body.sessionId
  await go(second)
  await page.waitForFunction(() => !document.querySelector('[data-live-captions]'))
  assert.equal(await page.$eval(`${connected} button[data-tooltip-detail^="Open "]`, el => el.textContent), sessionId)
  await page.setViewport({ width: 390, height: 844 })
  await press('[data-live-expand]'); await wait('[data-bottom-sheet] [data-live-hangup]')
  assert(await page.$('[data-bottom-sheet] [data-live-mic]'))
  await page.evaluate(() => Promise.all(document.querySelector('[data-bottom-sheet]').getAnimations({ subtree: true }).map(a => a.finished)))
  await screenshot('live-phone')
  const flip = '[data-bottom-sheet] button[aria-label="Flip camera"]'
  await press('[data-live-camera]'); await wait(flip)
  await press(flip); await wait(`${flip}:enabled`)
  assert.deepEqual(await page.evaluate(() => cameraRequests.slice(-2)), ['user', 'environment'])
  await page.evaluate(() => { window.failCamera = 1 })
  await press(flip); await wait(`${flip}:enabled`)
  assert.deepEqual(await page.evaluate(() => cameraRequests.slice(-2)), ['user', 'environment'])
  assert.equal(await page.evaluate(() => captures.at(-1).readyState), 'live')
  await page.evaluate(() => { window.failCamera = 2 })
  await press(flip); await wait('[data-live-camera]:enabled')
  assert.deepEqual(await page.evaluate(() => cameraRequests.slice(-2)), ['user', 'environment'])
  assert.match(await page.$eval(`${connected} [role=status]`, el => el.innerText), /audio only/)
  assert(await page.evaluate(() => mic.readyState === 'live' && captures.every(t => t.readyState === 'ended')
    && local.getSenders().every(s => s.track?.kind !== 'video')))
  await press('[data-live-hangup]'); await wait('[data-live-state=ended]')
  assert(await page.evaluate(() => mic.readyState === 'ended' && local.connectionState === 'closed'))
  await press('[data-live-state=ended] button[data-tooltip-detail^="Open "]')
  await wait(`[data-chat-session-id="${sessionId}"] .cm-content`)
  await page.evaluate(() => { remote.close(); window.noVideo = true })
  await dial(); await wait(connected)
  assert.equal(await page.$('[data-live-camera]'), null)
  assert.doesNotMatch(offers.at(-1).transport.sdp, /m=video/)
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
  await until(() => page.evaluate(() => local.connectionState === 'closed' && mic.readyState === 'ended'), 'page interruption')
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload()
  await waitForWebUiReady(page)
  await wait('[data-simple-app] [data-live-dial]')
  await dial('zh-CN'); await wait(connected)
  await screenshot('live-simple')
  await press('[data-live-hangup]'); await wait('[data-live-state=ended]')
  assert.deepEqual(errors, []); assert.deepEqual(failures, [])
} catch (error) {
  console.error({ errors, failures, offers: offers.length, requests: requests.length, state: await page?.evaluate(() => [location.pathname, document.body.innerText.slice(-450), ...[window.local, window.remote].map(pc => pc && [pc.connectionState, pc.iceConnectionState, pc.iceGatheringState, pc.signalingState, (pc.localDescription?.sdp.match(/a=candidate:/g) || []).length, (pc.remoteDescription?.sdp.match(/a=candidate:/g) || []).length])]) })
  throw error
} finally { await cleanup() }
