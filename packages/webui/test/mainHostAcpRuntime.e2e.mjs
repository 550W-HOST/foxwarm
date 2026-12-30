// Creation and presentation of configured ACP runtimes in the WebUI, against an owned real Main.
// No agent runs: creating a Session doesn't start its runtime.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, NEW_SESSION_DIALOG_TRIGGER, until } from './mainHostFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'

const fixture = await createHostFixture('acp-runtime')
try {
  const config = join(fixture.data, 'state/config.yaml')
  // `sh` stands in for an installed launcher; the missing one makes its runtime unavailable.
  await writeFile(config, (await readFile(config, 'utf8')) + 'acpRuntimes:\n  peer:\n    profile: antigravity\n    label: Peer agent\n    executable: /bin/sh\n  down:\n    profile: antigravity\n    executable: /nonexistent/agy\n')
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()

  const status = (await fixture.api('GET', '/api/setup/status')).body
  assert.deepEqual(status.capabilities.acpRuntimes.map(runtime => [runtime.name, runtime.label, runtime.available]), [['down', 'Antigravity', false], ['peer', 'Peer agent', true]])
  assert.match(status.capabilities.acpRuntimes[0].reason, /acpRuntimes\.down\.executable/)
  const unknown = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'unknown', runtime: 'missing' })
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body))
  assert.match(JSON.stringify(unknown.body), /configured: down, peer/)
  // Claude Code is the built-in ACP runtime; without its adapter it is unavailable but creatable.
  assert.equal(status.capabilities.claudeCode.available, false)
  assert.match(status.capabilities.claudeCode.reason, /claudeCode\.adapter/)
  const claude = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'claude', runtime: 'claude-code' })
  assert.equal(claude.status, 200, JSON.stringify(claude.body))
  const claudeRecord = (await fixture.api('GET', '/api/sessions')).body.sessions.find(session => session.id === 'claude')
  assert.equal(claudeRecord.runtime, 'acp')
  assert.equal(claudeRecord.runtimeName, 'claude-code')
  assert.equal(claudeRecord.modelLabel, 'Managed by Claude Code')

  const page = await fixture.openApp()
  await (await page.waitForSelector(NEW_SESSION_DIALOG_TRIGGER)).click()
  await page.waitForSelector('[role="dialog"]')
  await page.$$eval('[role="dialog"] summary', items => items.find(item => item.textContent === 'More options').click())
  const runtime = '[role="dialog"] [aria-label="Session runtime"]'
  const options = await readSelectOptions(page, runtime)
  assert.deepEqual(options.map(option => [option.value, option.label, option.disabled]), [
    ['foxwarm', 'Foxwarm', false],
    ['claude-code', 'Claude Code — unavailable', true],
    ['down', 'Antigravity — unavailable', true],
    ['peer', 'Peer agent', false],
  ])
  await chooseSelectOption(page, runtime, 'peer')
  await page.type('[role="dialog"] input[placeholder]', 'acp-web')
  await page.$$eval('[role="dialog"] button[type="submit"]', buttons => buttons[0].click())

  const created = await until(async () => {
    return (await fixture.api('GET', '/api/sessions')).body.sessions.find(session => session.id === 'acp-web')
  }, 'ACP Session created')
  assert.equal(created.runtime, 'acp')
  assert.equal(created.runtimeName, 'peer')
  assert.deepEqual(created.externalRuntime, { status: 'new', runtimeName: 'peer', canContinue: false })
  assert.equal(created.modelLabel, 'Managed by peer')

  // The row and the composer name the runtime; the Foxwarm model selector is replaced.
  await until(() => page.evaluate(() => [...document.querySelectorAll('span')].some(span => span.textContent === 'peer')), 'row runtime label')
  await until(() => page.evaluate(() => [...document.querySelectorAll('button[title="Model managed by peer"]')].some(button => button.textContent.startsWith('peer · '))), 'composer runtime label')
  await fixture.stop()
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
}
