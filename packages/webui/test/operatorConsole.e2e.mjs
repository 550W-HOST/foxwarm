import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'

// Exercise the exact assets in the WebUI output. The managed operator/replica test
// separately verifies routing, authentication, grants and transitions on real servers.
const bearer = 'operator-browser-test',
  boot = 'general-replica-2/boot'
// Expected console text comes from the catalogs: these tests check behavior and language choice, not copy.
const en = await catalog('operator'),
  zh = await catalog('operator', 'zh-CN'),
  zhLanguage = await catalog('language', 'zh-CN')
const textIs = (page, selector, text) => page.waitForFunction((s, t) => document.querySelector(s).textContent === t, {}, selector, text)
const textHas = (page, selector, text) => page.waitForFunction((s, t) => document.querySelector(s).textContent.includes(t), {}, selector, text)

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
    limits: '{"agentFileBytes":9223372036854775807,"agentImportBytes":536870912}',
    // Platform models, tenant defaults, grants and the tenants this run created.
    platform: { budgetUsd: 20, spentUsd: 3.42, periodStart: '2026-12-07T04:00:00Z', periodEnd: '2026-12-14T04:00:00Z' },
    defaults: {
      tenantUrl: 'https://{slug}.tenants.example/',
      limits: {},
      grants: { sandbox: { nodes: 2, execs: 4, lifecycleActionsPerHour: 30, ports: 12 } },
      defaultWeeklyBudgetUsd: 20,
    },
    grants: { alpha: { sandbox: { nodes: 2, execs: 4, lifecycleActionsPerHour: 30, ports: 12 } } },
    created: [],
    deleted: [],
    rotations: 0,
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
    if (path === 'tenants' && req.method === 'GET') {
      const others = op.created.map((slug) =>
        JSON.stringify({ slug, state: op.deleted.includes(slug) ? 'deleting' : 'active', profile: 'hosted', primaryHostname: `${slug}.tenants.example`, limits: {}, journal: {}, platform: op.platform && { ...op.platform, spentUsd: 0 } }),
      )
      res.end(
        `[{"slug":"alpha","state":"${op.deleted.includes('alpha') ? 'deleting' : op.state}","profile":"hosted","primaryHostname":"alpha.tenants.example","customDomains":[{"hostname":"chat.example","status":"active"},{"hostname":"new.example","status":"pending"}],"limits":${op.limits},"journal":{"enabled":${op.recording},"retentionDays":${op.retention}},"platform":${JSON.stringify(op.platform)}}${others.map((item) => ',' + item).join('')}]`,
      )
      return
    }
    if (path === 'defaults' && op.defaults) {
      res.end(JSON.stringify(op.defaults))
      return
    }
    if (path === 'tenants' && req.method === 'POST') {
      const { slug } = JSON.parse(body)
      op.created.push(slug)
      op.grants[slug] = structuredClone(op.defaults?.grants ?? {})
      res.writeHead(201)
      res.end(JSON.stringify({ slug, primaryHostname: `${slug}.tenants.example`, url: `https://${slug}.tenants.example/`, setupToken: `fwsetup_created_${slug}` }))
      return
    }
    let match = /^tenants\/([a-z0-9-]+)\/provider-grants(?:\?providerId=([^&]+))?$/.exec(path)
    if (match) {
      const grants = (op.grants[match[1]] ??= {})
      if (req.method === 'PUT') {
        const quotas = { nodes: 10, execs: 8, lifecycleActionsPerHour: 60, ports: 0, ...JSON.parse(body) }
        const changed = JSON.stringify(grants[match[2]]) !== JSON.stringify(quotas)
        grants[decodeURIComponent(match[2])] = quotas
        res.end(JSON.stringify({ slug: match[1], providerId: match[2], changed }))
      } else if (req.method === 'DELETE') {
        delete grants[decodeURIComponent(match[2])]
        res.end(JSON.stringify({ slug: match[1], providerId: match[2], changed: true }))
      } else res.end(JSON.stringify(grants))
      return
    }
    if ((match = /^tenants\/([a-z0-9-]+)\/rotate$/.exec(path)) && req.method === 'POST') {
      res.end(JSON.stringify({ setupToken: `fwsetup_rotated_${match[1]}_${++op.rotations}` }))
      return
    }
    if ((match = /^tenants\/([a-z0-9-]+)$/.exec(path)) && req.method === 'DELETE') {
      if (match[1] === 'alpha' && op.state === 'active') {
        res.writeHead(409)
        res.end('{"error":"Suspend the tenant before deleting it."}')
        return
      }
      op.deleted.push(match[1])
      res.writeHead(202)
      res.end('{}')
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
    // Application review, when this run enables it; otherwise the route is absent (404).
    if (op.applications && path === 'applications' && req.method === 'GET') {
      res.end(JSON.stringify(op.applications))
      return
    }
    const decision = op.applications && req.method === 'POST' && /^applications\/([^/]+)\/(approve|reject)$/.exec(path)
    if (decision) {
      const application = op.applications.find((item) => item.id === decision[1])
      if (op.refuseDecision) {
        res.writeHead(409)
        res.end(JSON.stringify({ error: op.refuseDecision }))
        return
      }
      application.state = decision[2] === 'approve' ? 'approved' : 'rejected'
      application.decidedAt = '2026-12-13T10:00:00Z'
      res.end(JSON.stringify({ id: application.id, slug: application.slug, state: application.state, tenantId: decision[2] === 'approve' ? 7 : null }))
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
      `chat.example · ${en.text('operator.domain.active')}`, `new.example · ${en.text('operator.domain.pending')}`,
    ])
    assert.deepEqual(await page.$$eval('#providerStatus li', (items) => items.map((item) => item.textContent)), [
      `pool: ${en.text('operator.provider.tenancyMismatch')}`,
      `child: ${en.text('operator.provider.parentNotGranted')}`,
      'future: new-diagnostic',
    ])
    assert.equal(await page.$eval('#retentionMode', (e) => e.value), 'unlimited')
    await page.select('#recording', 'true')
    // Agent imports is a known limit with its hint, so a stored value doesn't block other edits.
    const importBytes = '#moreLimits input[data-limit="agentImportBytes"]'
    assert.equal(await page.$eval(importBytes, (e) => e.value), '536870912')
    assert.equal(await page.$eval('#limitHint-agentImportBytes', (e) => e.textContent), en.text('operator.limit.agentImportBytesHint'))
    assert.equal(await page.$eval(importBytes, (e) => e.getAttribute('aria-describedby')), 'limitHint-agentImportBytes')
    await page.type('#limits label:first-child input', '4')
    await page.click('#save')
    await noticeIs(page, en.text('operator.settings.saved'))
    assert.match(requests.find((r) => r.method === 'PATCH').body, /"agentFileBytes":9223372036854775807/)
    assert.match(requests.find((r) => r.method === 'PATCH').body, /"agentImportBytes":536870912/)
    assert.equal(op.recording, true)
    assert.equal(op.retention, null)
    await page.select('#retentionMode', 'days')
    await page.type('#retention', '14')
    await page.click('#save')
    await page.waitForFunction(
      (saved) => document.querySelector('#notice').textContent === saved && document.querySelector('#retention').value === '14',
      {},
      en.text('operator.settings.saved'),
    )
    assert.equal(op.retention, 14)
    // The Agent imports allowance is edited like the other limits.
    await page.$eval('#moreLimitsSummary', (e) => (e.parentElement.open = true))
    await page.$eval(importBytes, (e) => (e.value = ''))
    await page.type(importBytes, '1073741824')
    await page.click('#save')
    await page.waitForFunction((s) => document.querySelector(s).value === '1073741824' && document.querySelector('#notice').textContent !== '', {}, importBytes)
    for (let wait = 0; !/"agentImportBytes":1073741824/.test(op.limits) && wait < 50; wait++) await new Promise((r) => setTimeout(r, 100))
    assert.match(lastRequest(op, 'PATCH', '/tenants/alpha').body, /"agentImportBytes":1073741824/)
    await screenshot(page, 'operator-more-limits-en')
    // A stored limit the console doesn't know still sends the operator to the CLI.
    const before = op.limits
    op.limits = '{"agentImportBytes":268435456,"futureLimit":3}'
    await page.click('#refresh')
    await page.waitForFunction((s) => document.querySelector(s).value === '268435456', {}, importBytes)
    const patches = requests.filter((r) => r.method === 'PATCH').length
    await page.type('#limits label:first-child input', '5')
    await page.click('#save')
    await noticeIs(page, en.text('operator.error.unknownLimits'))
    assert.equal(requests.filter((r) => r.method === 'PATCH').length, patches)
    op.limits = before
    await page.click('#refresh')
    await page.waitForFunction((s) => document.querySelector(s).value === '1073741824', {}, importBytes)
    await page.click('#stateAction')
    await textIs(page, '#stateAction', en.text('operator.state.resume'))
    await page.click('#stateAction')
    await textIs(page, '#stateAction', en.text('operator.state.suspend'))
    await page.click('#moveTenant')
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('No other eligible'))
    assert.equal(op.requestAction, null)
    op.acceptMove = true
    await page.click('#moveTenant')
    await textHas(page, '#leaseStatus', en.text('operator.placement.moveRequested'))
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
    await textHas(page, '#leaseStatus', en.text('operator.placement.releaseRequested'))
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

const screenshotDir = screenshotDirFor(import.meta.url)
async function screenshot(page, name, fullPage = true) {
  if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/${name}.png`, fullPage })
}
const noticeIs = (page, text) => page.waitForFunction((t) => document.querySelector('#notice').textContent === t, {}, text)
const lastRequest = (op, method, suffix) => op.requests.findLast((r) => r.method === method && r.url.endsWith(suffix))

async function signIn(page, origin) {
  await page.goto(origin)
  await page.type('#token', bearer)
  await page.click('#access button')
  await page.waitForSelector('#tenantRows button', { visible: true })
}

test('operator console creates a tenant, shows its setup token once, edits budget and grants, rotates and deletes', async () => {
  const op = operatorFixture()
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    const page = await browser.newPage()
    await page.setViewport({ width: 1100, height: 900 })
    page.on('dialog', (dialog) => dialog.accept())
    await signIn(page, origin)
    assert.equal(await page.$eval('#colSpend', (e) => e.hidden), false)
    assert.equal(await page.$eval('#tenantRows tr td:nth-child(6)', (e) => e.textContent), '$3.42 / $20.00')

    // New tenant: the slug, the address the deployment template gives it, and the defaults.
    await page.click('#newTenant')
    assert.equal(await page.$eval('#createDialog', (e) => e.open), true)
    await page.type('#slug', 'Beta')
    assert.equal(await page.$eval('#createSubmit', (e) => e.disabled), true)
    assert.equal(await page.$eval('#slugAddress', (e) => e.hidden), true)
    await page.$eval('#slug', (e) => (e.value = ''))
    await page.type('#slug', 'beta')
    assert.equal(await page.$eval('#slugAddressValue', (e) => e.textContent), 'https://beta.tenants.example/')
    assert.equal(
      await page.$eval('#createDefaults', (e) => e.textContent),
      `${en.text('operator.create.budget', { amount: '$20.00' })} ${en.text('operator.create.grants', { providers: 'sandbox' })}`,
    )
    await screenshot(page, 'operator-create-en', false)
    await page.click('#createSubmit')
    await page.waitForFunction(() => document.querySelector('#tokenDialog').open)
    assert.deepEqual(JSON.parse(lastRequest(op, 'POST', '/operator/v1/tenants').body), { slug: 'beta' })
    assert.equal(await page.$eval('#createDialog', (e) => e.open), false)
    assert.equal(await page.$eval('#tokenTitle', (e) => e.textContent), en.text('operator.token.createdTitle', { slug: 'beta' }))
    assert.equal(await page.$eval('#issuedUrl', (e) => e.value), 'https://beta.tenants.example/')
    assert.equal(await page.$eval('#issuedToken', (e) => e.value), 'fwsetup_created_beta')
    assert.equal(await page.$eval('#tokenNote', (e) => e.textContent), en.text('operator.token.note'))
    await page.click('#copyToken')
    await textIs(page, '#copyToken', en.text('operator.token.copied'))
    await page.waitForFunction(() => document.querySelector('#name').textContent === 'beta')
    await screenshot(page, 'operator-token-en', false)
    await page.click('#tokenDone')
    assert.equal(await page.$eval('#tokenDialog', (e) => e.open), false)
    // Shown once: nothing in the page keeps the token after the dialog closes.
    assert.equal(
      await page.evaluate(() => document.body.innerHTML.includes('fwsetup_') || [...document.querySelectorAll('input')].some((e) => e.value.includes('fwsetup_'))),
      false,
    )
    assert.equal(await page.$$eval('#tenantRows button', (items) => items.map((e) => e.textContent).join()), 'alpha,beta')
    assert.deepEqual(await page.$$eval('#grants [data-provider]', (rows) => rows.map((r) => r.dataset.provider)), ['sandbox'])

    // Weekly budget: this period's spend and reset, a decimal budget, refused text.
    await page.click('#tenantRows button')
    await page.waitForFunction(() => document.querySelector('#name').textContent === 'alpha')
    assert.match(await page.$eval('#platformUsage', (e) => e.textContent), en.pattern('operator.platform.usage', { spent: '$3.42', budget: '$20.00' }))
    assert.equal(await page.$eval('#budget', (e) => e.placeholder), en.text('operator.platform.defaultBudget', { amount: '$20.00' }))
    await page.type('#budget', 'ten')
    await page.click('#save')
    await noticeIs(page, en.text('operator.error.budget'))
    await page.$eval('#budget', (e) => (e.value = ''))
    await page.type('#budget', '7.50')
    await page.click('#save')
    await noticeIs(page, en.text('operator.settings.saved'))
    const patch = lastRequest(op, 'PATCH', '/tenants/alpha').body
    assert.match(patch, /"platformWeeklyUsd":7\.50/)
    assert.match(patch, /"agentFileBytes":9223372036854775807/)
    assert.equal(await page.$eval('#budget', (e) => e.value), '7.50')
    await screenshot(page, 'operator-detail-en')

    // Sandbox grant quotas through the grants API: edit, add with defaults left blank, remove.
    await page.waitForSelector('#grants [data-provider="sandbox"] input')
    assert.equal(await page.$eval('#grants [data-provider="sandbox"] input[data-quota="ports"]', (e) => e.value), '12')
    assert.equal(
      await page.$eval('#grants [data-provider="sandbox"] input[data-quota="ports"]', (e) => e.previousElementSibling.textContent),
      en.text('operator.grants.ports'),
    )
    await page.$eval('#grants [data-provider="sandbox"] input[data-quota="nodes"]', (e) => (e.value = ''))
    await page.type('#grants [data-provider="sandbox"] input[data-quota="nodes"]', '3')
    await page.$eval('#grants [data-provider="sandbox"] input[data-quota="ports"]', (e) => (e.value = ''))
    await page.type('#grants [data-provider="sandbox"] input[data-quota="ports"]', '01')
    await page.click('#grants [data-provider="sandbox"] button:not([type])')
    await noticeIs(page, en.text('operator.error.quota'))
    assert.equal(lastRequest(op, 'PUT', '?providerId=sandbox'), undefined)
    await page.$eval('#grants [data-provider="sandbox"] input[data-quota="ports"]', (e) => (e.value = ''))
    await page.type('#grants [data-provider="sandbox"] input[data-quota="ports"]', '7')
    await page.click('#grants [data-provider="sandbox"] button:not([type])')
    await noticeIs(page, en.text('operator.grants.saved'))
    assert.equal(lastRequest(op, 'PUT', '?providerId=sandbox').url, '/operator/v1/tenants/alpha/provider-grants?providerId=sandbox')
    assert.deepEqual(JSON.parse(lastRequest(op, 'PUT', '?providerId=sandbox').body), { nodes: 3, execs: 4, lifecycleActionsPerHour: 30, ports: 7 })
    await page.click('#addGrantSummary')
    await page.type('#grantProvider', 'gpu')
    await page.type('#grantQuotas input[data-quota="execs"]', '1')
    await page.click('#grantAdd')
    await noticeIs(page, en.text('operator.grants.saved'))
    assert.deepEqual(JSON.parse(lastRequest(op, 'PUT', '?providerId=gpu').body), { execs: 1 })
    await page.waitForSelector('#grants [data-provider="gpu"]')
    assert.equal(await page.$eval('#grants [data-provider="gpu"] input[data-quota="nodes"]', (e) => e.value), '10')
    assert.equal(await page.$eval('#grants [data-provider="gpu"] input[data-quota="ports"]', (e) => e.value), '0')
    await page.click('#grants [data-provider="gpu"] button[type="button"]')
    await noticeIs(page, en.text('operator.grants.removed'))
    assert.ok(lastRequest(op, 'DELETE', '?providerId=gpu'))
    assert.equal(await page.$('#grants [data-provider="gpu"]'), null)

    // A new setup token through rotation, shown once with the tenant address.
    await page.click('#rotate')
    await page.waitForFunction(() => document.querySelector('#tokenDialog').open)
    assert.equal(await page.$eval('#tokenTitle', (e) => e.textContent), en.text('operator.token.rotatedTitle', { slug: 'alpha' }))
    assert.equal(await page.$eval('#issuedUrl', (e) => e.value), 'https://alpha.tenants.example/')
    assert.equal(await page.$eval('#issuedToken', (e) => e.value), 'fwsetup_rotated_alpha_1')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('#tokenDialog').open && !document.querySelector('#issuedToken').value)

    // Deletion is offered once the tenant is suspended, and confirmed by typing the slug.
    assert.equal(await page.$eval('#delete', (e) => e.disabled), true)
    assert.equal(await page.$eval('#deleteHint', (e) => e.textContent), en.text('operator.delete.suspendFirst'))
    await page.click('#stateAction')
    await page.waitForFunction(() => !document.querySelector('#delete').disabled)
    assert.equal(op.state, 'suspended')
    assert.equal(await page.$eval('#deleteHint', (e) => e.textContent), en.text('operator.delete.hint'))
    await page.click('#delete')
    assert.equal(await page.$eval('#deleteTitle', (e) => e.textContent), en.text('operator.delete.dialogTitle', { slug: 'alpha' }))
    assert.equal(await page.$eval('#deleteSubmit', (e) => e.disabled), true)
    await page.type('#deleteConfirm', 'alph')
    assert.equal(await page.$eval('#deleteSubmit', (e) => e.disabled), true)
    assert.equal(op.deleted.length, 0)
    await page.type('#deleteConfirm', 'a')
    assert.equal(await page.$eval('#deleteSubmit', (e) => e.disabled), false)
    await page.click('#deleteSubmit')
    await noticeIs(page, en.text('operator.delete.started', { slug: 'alpha' }))
    assert.deepEqual(op.deleted, ['alpha'])
    assert.equal(lastRequest(op, 'DELETE', '/operator/v1/tenants/alpha').url, '/operator/v1/tenants/alpha')
    assert.equal(await page.$eval('#identity', (e) => e.textContent), `alpha.tenants.example · hosted · ${en.text('operator.state.deleting')}`)
    assert.equal(await page.$eval('#delete', (e) => e.disabled), true)
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
  } finally {
    await browser?.close()
    await close(server)
  }
})

test('operator console without published defaults or platform models shows the returned address and no budget', async () => {
  const op = operatorFixture()
  op.defaults = null
  op.platform = null
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    const page = await browser.newPage()
    await signIn(page, origin)
    assert.equal(await page.$eval('#colSpend', (e) => e.hidden), true)
    await page.click('#tenantRows button')
    assert.equal(await page.$eval('#platformFields', (e) => e.hidden), true)
    await page.click('#newTenant')
    await page.type('#slug', 'gamma')
    assert.equal(await page.$eval('#slugAddress', (e) => e.hidden), true)
    assert.equal(await page.$eval('#createDefaults', (e) => e.textContent), '')
    await page.click('#createSubmit')
    await page.waitForFunction(() => document.querySelector('#tokenDialog').open)
    assert.equal(await page.$eval('#issuedUrl', (e) => e.value), 'https://gamma.tenants.example/')
  } finally {
    await browser?.close()
    await close(server)
  }
})

test('operator console follows the stored language, then the browser language, and switches live', async () => {
  const op = operatorFixture()
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    // A Chinese browser with no stored choice.
    const zhPage = await browser.newPage()
    await zhPage.evaluateOnNewDocument(() => Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'en'] }))
    await zhPage.goto(origin)
    assert.equal(await zhPage.$eval('html', (e) => e.lang), 'zh-CN')
    assert.equal(await zhPage.$eval('#signinTitle', (e) => e.textContent), zh.text('operator.signin.title'))
    assert.equal(await zhPage.$eval('#language', (e) => e.value), 'auto')
    await zhPage.close()

    const page = await browser.newPage()
    await page.setViewport({ width: 1100, height: 900 })
    await signIn(page, origin)
    await page.click('#tenantRows button')
    await page.waitForSelector('#grants [data-provider="sandbox"]')
    // Unsaved edits survive a switch; every text, label and aria label follows it.
    await page.type('#budget', '12')
    await page.$eval('#grants [data-provider="sandbox"] input[data-quota="execs"]', (e) => (e.value = '6'))
    await page.select('#language', 'zh-CN')
    assert.equal(await page.$eval('html', (e) => e.lang), 'zh-CN')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_locale_v1')), 'zh-CN')
    assert.equal(await page.evaluate(() => document.title), zh.text('operator.title'))
    assert.equal(await page.$eval('#newTenant', (e) => e.textContent), zh.text('operator.create.open'))
    assert.equal(await page.$eval('#language', (e) => e.getAttribute('aria-label')), zhLanguage.text('language.title'))
    assert.equal(await page.$eval('#stateAction', (e) => e.textContent), zh.text('operator.state.suspend'))
    assert.equal(await page.$eval('#deleteHint', (e) => e.textContent), zh.text('operator.delete.suspendFirst'))
    assert.equal(await page.$eval('#delete', (e) => e.disabled), true)
    assert.equal(await page.$eval('#colSpend', (e) => e.textContent), zh.text('operator.tenants.spend'))
    assert.match(await page.$eval('#platformUsage', (e) => e.textContent), zh.pattern('operator.platform.usage', { spent: '$3.42', budget: '$20.00' }))
    assert.equal(
      await page.$eval('#grants [data-provider="sandbox"] button[type="button"]', (e) => e.getAttribute('aria-label')),
      zh.text('operator.grants.removeLabel', { provider: 'sandbox' }),
    )
    assert.deepEqual(await page.$$eval('#domains li', (items) => items.map((item) => item.textContent)), [
      `chat.example · ${zh.text('operator.domain.active')}`,
      `new.example · ${zh.text('operator.domain.pending')}`,
    ])
    assert.equal(await page.$eval('#budget', (e) => e.value), '12')
    assert.equal(await page.$eval('#grants [data-provider="sandbox"] input[data-quota="execs"]', (e) => e.value), '6')
    assert.equal(
      await page.$eval('#grants [data-provider="sandbox"] input[data-quota="ports"]', (e) => e.previousElementSibling.textContent),
      zh.text('operator.grants.ports'),
    )
    // No English left in the console's own text.
    const english = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      const found = []
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement
        if (!element || element.closest('[hidden], #tenantRows button, #tenantRows td:nth-child(3), #name, #identity, #domains, #providerStatus, #leaseStatus, #grants strong, .brand, option[lang], dialog:not([open])')) continue
        if (/[A-Za-z]{3,}/.test(node.textContent.replace(/Foxwarm|Provider|ToolScript|WebSocket|Agent|Blob|MCP|Webhook|CLI|sandbox|hosted|alpha|ID/g, ''))) found.push(node.textContent)
      }
      return found
    })
    assert.deepEqual(english, [])
    await page.$eval('#budget', (e) => (e.value = ''))
    await page.$eval('#grants [data-provider="sandbox"] input[data-quota="execs"]', (e) => (e.value = '4'))
    await screenshot(page, 'operator-detail-zh-CN')
    await page.click('#newTenant')
    await page.type('#slug', 'beta')
    await screenshot(page, 'operator-create-zh-CN', false)
    await page.click('#createSubmit')
    await page.waitForFunction(() => document.querySelector('#tokenDialog').open)
    assert.equal(await page.$eval('#tokenNote', (e) => e.textContent), zh.text('operator.token.note'))
    await screenshot(page, 'operator-token-zh-CN', false)
    await page.click('#tokenDone')

    // The stored choice wins over the browser language after a reload; Follow browser removes it.
    await page.reload()
    assert.equal(await page.$eval('#signinTitle', (e) => e.textContent), zh.text('operator.signin.title'))
    await page.select('#language', 'auto')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_locale_v1')), null)
    assert.equal(await page.$eval('#signinTitle', (e) => e.textContent), en.text('operator.signin.title'))
    assert.equal(await page.$eval('html', (e) => e.lang), 'en')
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
    await stateIs(en.text('operator.state.resume'))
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
    await stateIs(en.text('operator.state.suspend'))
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

test('operator console reviews applications: pending first, approve and reject with confirmation, errors as received', async () => {
  const op = operatorFixture()
  const applicant = (name, login) => ({ id: login, displayName: name, avatarUrl: null, identities: [{ provider: 'github', value: login, emailVerified: false }] })
  op.applications = [
    { id: 'app-1', account: applicant('Alice Example', 'alice'), slug: 'reading-group', note: 'A shared space for our reading group.', state: 'pending', createdAt: '2026-12-13T09:30:00Z', decidedAt: null, tenantId: null },
    { id: 'app-2', account: { ...applicant(null, 'bob@example.test'), identities: [{ provider: 'google', value: 'bob@example.test', emailVerified: true }] }, slug: 'bobs-lab', note: '', state: 'pending', createdAt: '2026-12-13T08:00:00Z', decidedAt: null, tenantId: null },
    { id: 'app-3', account: applicant('Carol', 'carol'), slug: 'old-name', note: '', state: 'rejected', createdAt: '2026-12-10T08:00:00Z', decidedAt: '2026-12-11T08:00:00Z', tenantId: null },
  ]
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    for (const [locale, messages, width] of [['en', en, 1100], ['en', en, 390], ['zh-CN', zh, 1100], ['zh-CN', zh, 390]]) {
      const page = await browser.newPage()
      await page.setViewport(width < 700 ? { width, height: 844, isMobile: true, hasTouch: true } : { width, height: 900 })
      await page.evaluateOnNewDocument((value) => localStorage.setItem('foxwarm_locale_v1', value), locale)
      await signIn(page, origin)
      assert.equal(await page.$eval('#showApplications', (e) => e.hidden), false)
      await page.click('#showApplications')
      assert.equal(await page.$eval('#tenants', (e) => e.hidden), true)
      assert.equal(await page.$eval('#detail', (e) => e.hidden), true)
      assert.deepEqual(await page.$$eval('#applicationRows tr', (rows) => rows.map((row) => row.dataset.application)), ['app-1', 'app-2', 'app-3'])
      assert.equal(await page.$eval('[data-application="app-1"] td:nth-child(2)', (e) => e.textContent), 'reading-group.tenants.example')
      assert.equal(await page.$eval('[data-application="app-2"] .account span', (e) => e.textContent), 'Google · bob@example.test')
      assert.equal(await page.$('[data-application="app-3"] button'), null)
      assert.match(await page.$eval('[data-application="app-3"] td:nth-child(5)', (e) => e.textContent), new RegExp('^' + messages.text('operator.applications.rejected')))
      // Submitted and decided times share one format.
      const [submitted, decided] = await page.$$eval('[data-application="app-3"] td:nth-child(4), [data-application="app-3"] td:nth-child(6)', (cells) => cells.map((cell) => cell.textContent))
      assert.equal(decided.length > 0 && decided.replace(/\d/g, '0') === submitted.replace(/\d/g, '0'), true, `${submitted} / ${decided}`)
      await screenshot(page, `operator-applications-${width < 700 ? 'mobile' : 'desktop'}-${locale}`)
      await page.evaluate(() => localStorage.clear())
      await page.close()
    }

    const page = await browser.newPage()
    await page.setViewport({ width: 1100, height: 900 })
    await signIn(page, origin)
    await page.click('#showApplications')
    // A dismissed confirmation sends nothing.
    let question
    page.once('dialog', (dialog) => { question = dialog.message(); void dialog.dismiss() })
    await page.click('[data-application="app-1"] button.primary')
    assert.equal(question, en.text('operator.applications.approveConfirm', { slug: 'reading-group', account: 'Alice Example' }))
    assert.equal(lastRequest(op, 'POST', '/approve'), undefined)
    // A refused decision shows the operator's error as received and leaves the row pending.
    op.refuseDecision = 'The slug reading-group is no longer available.'
    page.once('dialog', (dialog) => dialog.accept())
    await page.click('[data-application="app-1"] button.primary')
    await noticeIs(page, 'The slug reading-group is no longer available.')
    op.refuseDecision = null
    // Decided meanwhile by someone else: the list is reread and the error stays.
    op.applications[1].state = 'approved'
    op.applications[1].decidedAt = '2026-12-13T09:59:00Z'
    op.refuseDecision = 'This application has already been decided.'
    page.once('dialog', (dialog) => dialog.accept())
    await page.click('[data-application="app-2"] button:not(.primary)')
    await page.waitForFunction(() => !document.querySelector('[data-application="app-2"] button'))
    await noticeIs(page, 'This application has already been decided.')
    op.refuseDecision = null
    op.applications[1].state = 'pending'
    op.applications[1].decidedAt = null
    await page.click('#refresh')
    await page.waitForSelector('[data-application="app-2"] button')
    page.once('dialog', (dialog) => dialog.accept())
    await page.click('[data-application="app-1"] button.primary')
    await noticeIs(page, en.text('operator.applications.approvedNotice', { slug: 'reading-group' }))
    assert.equal(op.applications[0].state, 'approved')
    assert.equal(await page.$('[data-application="app-1"] button'), null)
    page.once('dialog', (dialog) => { question = dialog.message(); void dialog.accept() })
    await page.click('[data-application="app-2"] button:not(.primary)')
    assert.equal(question, en.text('operator.applications.rejectConfirm', { slug: 'bobs-lab', account: 'bob@example.test' }))
    await noticeIs(page, en.text('operator.applications.rejectedNotice', { slug: 'bobs-lab' }))
    assert.equal(op.applications[1].state, 'rejected')
    await screenshot(page, 'operator-applications-decided-desktop-en')
  } finally {
    await browser?.close()
    await close(server)
  }
})

test('operator console without application review hides the view', async () => {
  const op = operatorFixture()
  const { server, origin } = await listen(op.handle)
  let browser
  try {
    browser = await launch()
    const page = await browser.newPage()
    await signIn(page, origin)
    assert.equal(await page.$eval('#showApplications', (e) => e.hidden), true)
  } finally {
    await browser?.close()
    await close(server)
  }
})
