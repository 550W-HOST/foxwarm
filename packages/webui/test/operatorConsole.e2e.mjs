import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'

// Exercise the exact assets in the WebUI output. The managed operator/replica test
// separately verifies routing, authentication, grants and transitions on real servers.
const bearer = 'operator-browser-test',
  boot = 'general-replica-2/boot'

async function serveConsole(req, res) {
  const files = {
    '/': ['index.html', 'text/html'],
    '/operator/console.js': ['console.js', 'text/javascript'],
    '/operator/console.css': ['console.css', 'text/css'],
  }
  if (!Object.hasOwn(files, req.url)) return false
  const [file, mime] = files[req.url]
  res.writeHead(200, { 'content-type': mime })
  res.end(await readFile(new URL(`../dist/operator/${file}`, import.meta.url)))
  return true
}

// Operator console resources and API with bearer-only authentication; it never reads cookies.
function operatorFixture() {
  const op = {
    requests: [],
    requestAction: null,
    draining: false,
    acceptMove: false,
    revoked: false,
    state: 'active',
    recording: false,
    retention: null,
    limits: '{"agentFileBytes":9223372036854775807}',
  }
  op.handle = async (req, res) => {
    if (await serveConsole(req, res)) return
    if (!req.url.startsWith('/operator/v1/')) {
      res.writeHead(404)
      res.end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    op.requests.push({
      url: req.url,
      auth: req.headers.authorization,
      cookie: req.headers.cookie,
      method: req.method,
      body,
    })
    if (op.revoked || req.headers.authorization !== `Bearer ${bearer}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"An operator bearer token is required."}')
      return
    }
    const path = req.url.slice('/operator/v1/'.length)
    res.setHeader('content-type', 'application/json')
    if (path === 'tenants') {
      res.end(
        `[{"slug":"alpha","state":"${op.state}","profile":"hosted","customDomains":[{"hostname":"chat.example","status":"active"},{"hostname":"new.example","status":"pending"}],"limits":${op.limits},"journal":{"enabled":${op.recording},"retentionDays":${op.retention}}}]`,
      )
      return
    }
    if (path === 'placement') {
      res.end(
        JSON.stringify({
          tenants: [
            {
              slug: 'alpha',
              tenantId: 42,
              epoch: 9,
              owner: boot,
              requestedAction: op.requestAction,
              drainingSince: null,
              hot: 2,
              busy: 1,
              providerProblems: {
                pool: 'tenancy-mismatch',
                child: 'parent-not-granted',
                future: 'new-diagnostic',
              },
            },
          ],
          replicas: [
            {
              id: boot,
              name: 'general-replica-2',
              heldGrants: 1,
              role: 'master-host',
              version: 'test',
              draining: op.draining,
              heartbeatAt: '2025-01-01T01:00Z',
            },
          ],
        }),
      )
      return
    }
    if (req.method === 'POST' && (path === 'tenants/alpha/move' || path === 'tenants/alpha/release')) {
      if (path.endsWith('move') && !op.acceptMove) {
        res.writeHead(409)
        res.end('{"error":"No other eligible replica can take this tenant."}')
        return
      }
      op.requestAction = path.endsWith('move') ? 'move' : 'release'
      res.writeHead(202)
      res.end('{}')
      return
    }
    if (req.method === 'POST' && path === 'replicas/drain') {
      op.draining = true
      res.writeHead(202)
      res.end('{}')
      return
    }
    if (path === 'tenants/alpha' && req.method === 'PATCH') {
      const patch = JSON.parse(body)
      if (patch.journal) {
        op.recording = patch.journal.enabled
        op.retention = patch.journal.retentionDays
      }
      if (patch.limits) op.limits = body.match(/"limits":(\{[^}]+\})/)[1]
      res.end('{}')
      return
    }
    if (req.method === 'POST' && (path === 'tenants/alpha/suspend' || path === 'tenants/alpha/resume')) {
      op.state = path.endsWith('resume') ? 'active' : 'suspended'
      res.end('{}')
      return
    }
    res.writeHead(404)
    res.end()
  }
  return op
}

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, origin: `http://127.0.0.1:${server.address().port}` }
}

async function close(server) {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}

function launch() {
  return puppeteer.launch({
    executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox'],
  })
}

test('operator console signs in, edits limits and journal, follows placement and suspends and resumes', async () => {
  const op = operatorFixture(),
    requests = op.requests
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    const page = await browser.newPage()
    await page.setViewport({ width: 390, height: 844 })
    page.on('dialog', (dialog) => dialog.accept())
    await page.goto(origin)
    await page.type('#token', 'wrong')
    await page.click('#access button')
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('required'))
    await page.type('#token', bearer)
    await page.click('#access button')
    await page.waitForSelector('#tenantRows button', { visible: true })
    const lineCount = (cell) => {
      const range = document.createRange()
      range.selectNodeContents(cell)
      return range.getClientRects().length
    }
    assert.equal(await page.$eval('#tenantRows td:nth-child(3)', lineCount), 1)
    await page.click('#tenantRows button')
    assert.deepEqual(await page.$$eval('#domains li', (items) => items.map((item) => item.textContent)), [
      'chat.example · Active', 'new.example · Pending',
    ])
    assert.deepEqual(await page.$$eval('#providerStatus li', (items) => items.map((item) => item.textContent)), [
      'pool: tenancy mismatch',
      'child: parent Provider not granted',
      'future: new-diagnostic',
    ])
    assert.equal(await page.$eval('#retentionMode', (e) => e.value), 'unlimited')
    await page.select('#recording', 'true')
    await page.type('#limits label:first-child input', '4')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#notice').textContent === 'Settings saved.')
    assert.match(requests.find((r) => r.method === 'PATCH').body, /"agentFileBytes":9223372036854775807/)
    assert.equal(op.recording, true)
    assert.equal(op.retention, null)
    await page.select('#retentionMode', 'days')
    await page.type('#retention', '14')
    await page.click('#save')
    await page.waitForFunction(
      () =>
        document.querySelector('#notice').textContent === 'Settings saved.' &&
        document.querySelector('#retention').value === '14',
    )
    assert.equal(op.retention, 14)
    await page.click('#stateAction')
    await page.waitForFunction(() => document.querySelector('#stateAction').textContent === 'Resume tenant')
    await page.click('#stateAction')
    await page.waitForFunction(() => document.querySelector('#stateAction').textContent === 'Suspend tenant')
    await page.click('#moveTenant')
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('No other eligible'))
    assert.equal(op.requestAction, null)
    op.acceptMove = true
    await page.click('#moveTenant')
    await page.waitForFunction(() => document.querySelector('#leaseStatus').textContent.includes('Move requested'))
    assert.equal(await page.$eval('#releaseTenant', (e) => e.disabled), true)
    assert.deepEqual(JSON.parse(requests.findLast((r) => r.url.endsWith('/move')).body), {
      tenantId: 42,
      owner: boot,
      epoch: 9,
    })
    op.requestAction = null
    await page.click('#refresh')
    await page.waitForFunction(() => !document.querySelector('#releaseTenant').disabled)
    await page.click('#releaseTenant')
    await page.waitForFunction(() =>
      document.querySelector('#leaseStatus').textContent.includes('Release requested'),
    )
    await page.click('#showReplicas')
    assert.equal(await page.$eval('#replicaRows tr td', (e) => e.textContent), boot)
    assert.equal(await page.$eval('#replicaRows tr td', lineCount), 1)
    assert.equal(await page.$eval('#replicaRows tr td:nth-child(2)', lineCount), 1)
    await page.click('#replicaRows button')
    await page.waitForFunction(() => document.querySelector('#replicaRows button').disabled)
    assert.deepEqual(JSON.parse(requests.find((r) => r.url.endsWith('/replicas/drain')).body), { boot })
    assert.equal(await page.$eval('#detail', (e) => e.hidden), true)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
    assert.equal((await page.cookies()).length, 0)
    assert.equal(
      requests.some((r) => r.url.includes(bearer) || r.cookie),
      false,
    )
    await page.click('#signout')
    assert.equal(await page.$eval('#workspace', (e) => e.hidden), true)
    assert.equal(await page.$eval('#token', (e) => e.value), '')
    await page.reload()
    assert.equal(await page.$eval('#signin', (e) => e.hidden), false)
  } finally {
    await browser?.close()
    await close(server)
  }
})

// An ordinary cookie-session SSO gateway in front of the whole operator origin, including
// /operator/v1. It redirects any request without a live session to a cross-origin identity
// provider and forwards authenticated requests unchanged.
test('operator console works behind a same-origin cookie SSO gateway that still requires the bearer', async () => {
  const op = operatorFixture(),
    sessions = new Set(),
    gatewayRequests = [],
    idpRequests = []
  let gatewayOrigin,
    issued = 0
  const sessionOf = (req) => /(?:^|;\s*)gw_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
  const idp = await listen((req, res) => {
    idpRequests.push({ url: req.url, auth: req.headers.authorization, method: req.method })
    const back = new URL(req.url, 'http://idp').searchParams.get('rd') ?? '/'
    res.writeHead(302, { location: `${gatewayOrigin}/sso/callback?rd=${encodeURIComponent(back)}` })
    res.end()
  })
  const gateway = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://gateway')
    gatewayRequests.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, method: req.method })
    if (url.pathname === '/sso/callback') {
      const id = `gw-${++issued}`
      sessions.add(id)
      res.writeHead(302, {
        'set-cookie': `gw_session=${id}; Path=/; HttpOnly; SameSite=Lax`,
        location: url.searchParams.get('rd') ?? '/',
      })
      res.end()
      return
    }
    if (!sessions.has(sessionOf(req))) {
      res.writeHead(302, { location: `${idp.origin}/authorize?rd=${encodeURIComponent(req.url)}` })
      res.end()
      return
    }
    await op.handle(req, res)
  })
  gatewayOrigin = gateway.origin
  const origin = gateway.origin
  let browser
  try {
    browser = await launch()
    const page = await browser.newPage()
    page.on('dialog', (dialog) => dialog.accept())
    const stateIs = (text) =>
      page.waitForFunction((t) => document.querySelector('#stateAction').textContent === t, {}, text)
    const failsAtGateway = async (click) => {
      const reached = op.requests.length,
        redirected = idpRequests.length
      await page.$eval('#notice', (e) => (e.textContent = ''))
      await page.click(click)
      await page.waitForFunction(() => document.querySelector('#notice').textContent !== '')
      assert.equal(op.requests.length, reached, 'the gateway must stop the request')
      assert.equal(idpRequests.length, redirected, 'the console must not follow the gateway redirect')
      assert.equal(gatewayRequests.at(-1).auth, `Bearer ${bearer}`)
      assert.equal(await page.$eval('#workspace', (e) => e.hidden), false)
    }

    // Shell: the gateway's own sign-in flow establishes its session before the console loads.
    await page.goto(origin)
    assert.equal(page.url(), `${origin}/`)
    assert.deepEqual(
      idpRequests.map((r) => r.url),
      [`/authorize?rd=${encodeURIComponent('/')}`],
    )
    assert.equal(await page.$eval('#signin', (e) => e.hidden), false)

    // Read: a gateway session alone does not authenticate operator API calls.
    await page.type('#token', 'wrong')
    await page.click('#access button')
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('required'))
    assert.deepEqual(
      op.requests.map((r) => [r.auth, r.cookie]),
      [
        ['Bearer wrong', 'gw_session=gw-1'],
        ['Bearer wrong', 'gw_session=gw-1'],
      ],
    )
    await page.type('#token', bearer)
    await page.click('#access button')
    await page.waitForSelector('#tenantRows button', { visible: true })
    await page.click('#tenantRows button')

    // Mutation with both layers.
    await page.click('#stateAction')
    await stateIs('Resume tenant')
    assert.equal(op.state, 'suspended')

    // An expired gateway session blocks reads and mutations. The redirect is not followed and
    // the console keeps its in-memory sign-in.
    sessions.clear()
    await failsAtGateway('#refresh')
    await failsAtGateway('#stateAction')
    assert.equal(op.state, 'suspended')

    // Signing in to the gateway again in another tab restores access without a new bearer.
    const other = await browser.newPage()
    await other.goto(origin)
    await other.close()
    await page.click('#stateAction')
    await stateIs('Suspend tenant')
    assert.equal(op.state, 'active')
    assert.equal(op.requests.at(-1).cookie, 'gw_session=gw-2')

    // A revoked bearer is refused behind a live gateway session and signs the console out.
    op.revoked = true
    await page.click('#stateAction')
    await page.waitForSelector('#signin', { visible: true })
    assert.equal(op.state, 'active')
    assert.equal(op.requests.at(-1).url, '/operator/v1/tenants/alpha/suspend')

    // Nothing persists the bearer or sends it beyond the operator origin.
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
    assert.deepEqual(
      (await page.cookies()).map((c) => [c.name, c.httpOnly]),
      [['gw_session', true]],
    )
    assert.equal(
      idpRequests.some((r) => r.auth || r.url.includes(bearer)),
      false,
    )
    assert.equal(
      gatewayRequests.some((r) => r.url.includes(bearer) || (r.auth && !r.url.startsWith('/operator/v1/'))),
      false,
    )
    await page.reload()
    assert.equal(await page.$eval('#signin', (e) => e.hidden), false)
    assert.equal(await page.$eval('#token', (e) => e.value), '')
  } finally {
    await browser?.close()
    await close(gateway.server)
    await close(idp.server)
  }
})
