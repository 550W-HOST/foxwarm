// Management › MCP, Tool authorization, Secrets and Logs in English and Chinese, on a desktop and
// a phone viewport. Expected text comes from the catalogs; server-produced text stays as received.
import assert from 'node:assert/strict'
import test from 'node:test'
import { catalog } from './i18nCatalog.mjs'
import { createHostFixture } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const viewports = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
}

test('MCP, Tool authorization, Secrets and Logs follow the chosen language', async () => {
  const host = await createHostFixture('management-language')
  try {
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const added = await host.api('PUT', '/api/setup/mcp/docs-search', { server: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', enable: true }, revision: 'absent' })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    // A refused connection leaves a failed observation with the server's own reason.
    await host.api('POST', '/api/setup/mcp/docs-search/check', {})
    const secret = await host.api('PUT', '/api/setup/secrets/deploy-token', { value: 'synthetic-deploy-token-0123456789', description: 'CI deploy token' })
    assert.equal(secret.status, 200, JSON.stringify(secret.body))

    const page = await host.openApp()
    page.setDefaultTimeout(15_000)
    const open = async section => {
      await page.evaluate(target => { location.hash = `tab/manage:${target}` }, section)
      await page.waitForSelector(`[data-management-section-content="${section}"]`, { visible: true })
    }
    const textOf = selector => page.$eval(selector, node => node.textContent.trim())

    for (const locale of ['en', 'zh-CN']) {
      await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      const mcp = await catalog('mcp', locale)
      const authorization = await catalog('toolAuthorization', locale)
      const secrets = await catalog('secrets', locale)
      const logs = await catalog('logs', locale)
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        await page.reload({ waitUntil: 'domcontentloaded' })
        await waitForWebUiReady(page)
        await page.waitForFunction(value => document.documentElement.lang === value, {}, locale)
        const capture = (step, caption) => shot(page, { journey: 'J10', step, caption, name: `${step}-${locale}-${device}` })

        await open('mcp')
        await page.waitForSelector('[data-mcp-status="failing"]')
        assert.equal(await textOf('[data-mcp-check-all]'), mcp.text('mcp.checkAll'))
        assert.equal(await textOf('[data-mcp-add]'), mcp.text('mcp.add'))
        // The whole status line is one localized sentence around the server's reason.
        assert.match(await textOf('[data-mcp-status="failing"]'), mcp.pattern('mcp.status.failed'))
        assert.equal(await page.$('[data-setup-mcp] h2'), null, 'the page header already names the section')
        await capture('mcp', 'MCP servers with a failed connection')

        await open('authorization')
        await page.waitForSelector('[data-authorization-absent]')
        assert.equal(await textOf('[data-authorization-absent]'), authorization.text('toolAuthorization.absent'))
        assert.equal(await page.$('[data-management-section-content="authorization"] h2'), null)
        await capture('authorization', 'Tool authorization without a policy')

        await open('secrets')
        await page.waitForSelector('[data-secret="deploy-token"]')
        assert.equal(await textOf('[data-secret="deploy-token"] [data-secret-action="replace"]'), secrets.text('secrets.replaceValue'))
        assert.match(await page.$eval('[data-secret="deploy-token"]', node => node.innerText), new RegExp(secrets.text('secrets.notUsed')))
        assert.equal(await page.$$eval('[data-setup-secrets] h2', nodes => nodes.map(node => node.textContent).join('|')), secrets.text('secrets.add.title'))
        await capture('secrets', 'Saved secrets and the add form')

        await open('logs')
        await page.waitForSelector('[data-logs-line-count]')
        const toolbar = await page.$$eval('[data-logs-toolbar] button', nodes => nodes.map(node => node.textContent.trim()))
        assert.deepEqual(toolbar, ['logs.older', 'logs.newer', 'logs.latest', 'logs.jump'].map(key => logs.text(key)))
        await capture('logs', 'Logs toolbar')
      }
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})
