// A PEM key pasted into each secret field of the real WebUI keeps its line breaks through the
// store to a command's environment, where openssl reads it, and stays masked when the command
// prints it whole, in part or re-encoded.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

const FIELD = '[data-secret-input]'
const FORM = '[data-question-dock] [data-question-form]'
const newKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  return { pem: privateKey, publicKey, lines: privateKey.trim().split('\n') }
}
const keys = { asked: newKey(), added: newKey(), replaced: newKey() }
const names = { asked: 'asked-key', added: 'added-key', replaced: 'replaced-key' }
const PRINTS = {
  whole: `printf '%s\\n' "$KEY"`,
  numbered: `printf '%s\\n' "$KEY" | cat -n`,
  some: `printf '%s\\n' "$KEY" | sed -n '3,6p'`,
  crlf: `printf '%s\\n' "$KEY" | sed 's/$/\\r/'`,
  joined: `printf '%s' "$KEY" | tr -d '\\n'`,
  spaced: 'echo $KEY',
  json: `python3 -c 'import json,os; print(json.dumps({"key": os.environ["KEY"] + "\\n"}))'`,
  body: `printf '%s\\n' "$KEY" | grep -v -- -----`,
}

const fixture = await createHostFixture('secret-input')
const failures = [], outputs = new Map(), requests = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    requests.push(raw)
    const input = JSON.parse(raw).input
    for (const row of input) if (row.type === 'function_call_output') outputs.set(row.call_id, typeof row.output === 'string' ? row.output : JSON.stringify(row.output))
    const users = input.filter(row => row.role === 'user').map(row => [row.content].flat().map(part => part.text ?? part).join('\n'))
    const command = users.map(value => value.match(/DO\[(.+?)\]DO/s)?.[1]).findLast(Boolean)
    const call = command && JSON.parse(command)
    const output = call && !outputs.has(call.id)
      ? [{ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }]
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

let failed = false
try {
  await fixture.start()
  await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
  const page = await fixture.openApp()
  page.setDefaultTimeout(12000)
  await page.setViewport({ width: 1280, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  const writes = []
  page.on('request', request => { if (['PUT', 'POST'].includes(request.method()) && /\/answer$|\/setup\/secrets\//.test(request.url())) writes.push(JSON.parse(request.postData())) })

  // A real clipboard, filled from and read into a plain page.
  const scratch = await page.browser().newPage()
  await scratch.setContent('<textarea></textarea>')
  const chord = async (target, key) => { await target.keyboard.down('Control'); await target.keyboard.press(key); await target.keyboard.up('Control') }
  const copyText = async text => {
    await scratch.bringToFront()
    await scratch.$eval('textarea', (element, text) => { element.value = text; element.focus(); element.select() }, text)
    await chord(scratch, 'c'); await page.bringToFront()
  }
  const clipboard = async () => {
    await scratch.bringToFront()
    await scratch.$eval('textarea', element => { element.value = ''; element.focus() })
    await chord(scratch, 'v'); const text = await scratch.$eval('textarea', element => element.value)
    await page.bringToFront(); return text
  }
  const paste = async (selector, text) => { await copyText(text); await page.focus(selector); await chord(page, 'v') }
  const field = selector => page.$eval(selector, element => ({
    value: element.value, height: element.offsetHeight, rows: element.rows, scrolls: element.scrollHeight > element.clientHeight,
    mask: getComputedStyle(element).webkitTextSecurity, count: element.parentElement.querySelector('[role="status"]').textContent,
  }))
  const pasted = async (selector, key) => {
    const empty = await field(selector)
    assert.deepEqual([empty.rows, empty.count, empty.scrolls], [1, '', false])
    const before = writes.length
    await paste(selector, key.pem)
    const full = await field(selector)
    assert.equal(full.value, key.pem, 'the field keeps the line breaks')
    assert.equal(full.mask, 'disc')
    assert.equal(full.count, `${key.lines.length} lines`)
    assert.equal(full.rows, 6); assert(full.scrolls); assert(full.height > empty.height)
    assert.equal(writes.length, before, 'pasting never submits')
    await copyText('unrelated clipboard text')
    await page.focus(selector); await chord(page, 'a'); await chord(page, 'c'); await chord(page, 'x')
    assert.equal((await field(selector)).value, key.pem, 'cutting leaves the value')
    assert.equal(await clipboard(), 'unrelated clipboard text', 'the value is not copied out')
    return empty
  }

  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'secret-input' })).status, 200)
  await page.evaluate(() => window.foxwarmTest.switchToSession('secret-input'))
  let calls = 0
  const perform = async (name, args) => {
    const id = 'call-' + ++calls
    const sent = await fixture.api('POST', '/api/sessions/secret-input/message', { text: `DO[${JSON.stringify({ id, name, args })}]DO` })
    assert(sent.status < 300, JSON.stringify(sent.body))
    return id
  }

  // The question in a conversation. In this send mode Enter adds a line and Ctrl+Enter submits.
  await perform('ask_user', { afterAsk: 'wait', questions: [{ question: 'Deploy key?', secret: { name: names.asked } }] })
  await page.waitForSelector(`${FORM} ${FIELD}`)
  await pasted(`${FORM} ${FIELD}`, keys.asked)
  // A key file dropped on the field is ignored; elsewhere in the Chat a file becomes an attachment.
  const dropFile = (selector, name) => page.$eval(selector, (element, name) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['synthetic file'], name))
    return ['dragover', 'drop'].map(type => !element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer })))
  }, name)
  const chatHas = text => page.evaluate(text => document.querySelector('.foxwarm-chat-root').textContent.includes(text) || JSON.stringify({ ...localStorage }).includes(text), text)
  assert.deepEqual(await dropFile(`${FORM} ${FIELD}`, 'dropped-key.p8'), [true, true], 'the browser does not open or insert the file')
  assert.deepEqual(await dropFile('.foxwarm-chat-root', 'ordinary.txt'), [true, true])
  await until(() => chatHas('ordinary.txt'), 'the ordinary attachment')
  assert.equal(await chatHas('dropped-key.p8'), false)
  assert.equal((await field(`${FORM} ${FIELD}`)).value, keys.asked.pem)
  await page.focus(`${FORM} ${FIELD}`)
  await chord(page, 'Enter')
  await page.waitForSelector(FORM, { hidden: true })
  assert.deepEqual(writes.pop(), { answers: [{ value: keys.asked.pem }] })

  // Management Center: a new secret, then a new value for an existing one.
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'secrets')
  const openAdd = async name => {
    await page.waitForSelector('[data-management-actions] [data-secret-add]:not(:disabled)')
    await page.click('[data-management-actions] [data-secret-add]')
    await page.waitForSelector('dialog[data-secret-add-dialog][open]')
    await page.type('#setup-secret-name', name)
  }
  await openAdd(names.added)
  await page.focus('#setup-secret-value'); await page.keyboard.press('Enter')
  assert.equal((await field('#setup-secret-value')).value, '', 'Enter does nothing while Save is off')
  const empty = await pasted('#setup-secret-value', keys.added)
  assert.equal(empty.height, await page.$eval('#setup-secret-name', element => element.offsetHeight), 'one row is as tall as an input')
  await page.focus('#setup-secret-value'); await page.keyboard.press('Enter')
  await page.waitForSelector(`[data-secret="${names.added}"]`)
  assert.equal(writes.pop().value, keys.added.pem)

  await openAdd(names.replaced)
  await page.type('#setup-secret-value', 'first')
  await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift')
  await page.type('#setup-secret-value', 'second')
  assert.deepEqual([(await field('#setup-secret-value')).value, (await field('#setup-secret-value')).rows], ['first\nsecond', 2])
  await page.keyboard.press('Enter')
  await page.waitForSelector(`[data-secret="${names.replaced}"]`)
  await page.waitForSelector('dialog[data-secret-add-dialog]', { hidden: true })
  const row = `[data-secret="${names.replaced}"]`
  await page.click(`${row} [data-secret-action="replace"]`)
  await page.waitForSelector(`${row} ${FIELD}`)
  await pasted(`${row} ${FIELD}`, keys.replaced)
  await page.focus(`${row} ${FIELD}`); await page.keyboard.press('Enter')
  await page.waitForSelector(`${row} ${FIELD}`, { hidden: true })
  assert.equal(writes.pop().value, keys.replaced.pem)

  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  for (const { lines } of Object.values(keys)) assert(!kept.includes(lines[3]), 'no typed value in browser storage')

  // The commands' environment, and what their output shows the model.
  const run = async (key, command) => {
    const id = await perform('exec', { summary: 'Synthetic key check', command, secretEnv: { KEY: names[key] } })
    return until(() => outputs.get(id), `output of ${command}`)
  }
  for (const key of Object.keys(keys)) {
    const output = (await run(key, `printf '%s\\n' "$KEY" | openssl pkey -pubout; echo "breaks: $(printf '%s' "$KEY" | wc -l)"`)).replaceAll('\\n', '\n')
    assert(output.includes(keys[key].publicKey.trim()), `openssl reads ${key}: ${output}`)
    assert(output.includes(`breaks: ${keys[key].lines.length - 1}\n`), output)
  }
  for (const [form, command] of Object.entries(PRINTS)) {
    const output = await run('asked', command)
    assert(output.includes(`[[FW_SECRET:${names.asked}]]`), `${form}: ${output}`)
    const leaked = keys.asked.lines.slice(1, -1).filter(line => output.includes(line) && !(form === 'numbered' && line.length < 20))
    assert.deepEqual(leaked, [], `${form} is masked`)
  }
  for (const { lines } of Object.values(keys)) for (const line of lines.slice(1, -2)) assert(!requests.some(raw => raw.includes(line)), 'the model never sees a line of a key')
  assert.deepEqual(failures, [])
  await fixture.stop()
  console.log('Secret fields: pasted keys keep their lines in all three places, reach commands intact and stay masked in output.')
} catch (error) {
  failed = true
  console.error(failures.join('\n'))
  throw error
} finally {
  if (failed) await fixture.retainDiagnostics()
  await fixture.cleanup(); model.close()
}
