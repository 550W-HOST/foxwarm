// What New agent makes of a template's answers (agentTemplates.ts): the memory, also of templates
// written before answers had a section of their own, and the display name and ID.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/agentTemplates.ts', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent',
})
const { readAgentTemplate, templateFirstMessage, templateMemory, templateIdentity, agentIdFromName } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const root = new URL('../../../skills/agent-management/references/agent-templates/', import.meta.url)
const builtIn = async (id, locale) => {
  const files = {}
  for (const name of await readdir(new URL(`${id}/`, root))) files[name] = await readFile(new URL(`${id}/${name}`, root), 'utf8')
  return readAgentTemplate(id, files, locale)
}

test('answers get a section of their own, over several lines, and leave no trace when empty', async () => {
  for (const id of await readdir(root)) for (const locale of ['en', 'zh-CN']) {
    const template = await builtIn(id, locale)
    const lines = ['First line.', '', '- a list item']
    const filled = templateMemory(template, { name: 'Tidepool $& site', answer: `${lines.join('\n')}\n` })
    // The answer starts a paragraph under a heading and isn't the end of another sentence.
    assert.match(filled, new RegExp(`\\n\\n${lines.join('\\n')}\\n(\\n#|$)`), `${id} ${locale}`)
    if (template.asksName) assert.match(filled, /[:：] ?Tidepool \$& site\n/)
    const empty = templateMemory(template, { name: '', answer: '' })
    for (const memory of [filled, empty]) {
      assert.doesNotMatch(memory, /\{\{|\n{3}/, `${id} ${locale}`)
      // No heading is left without content.
      assert.doesNotMatch(memory, /^(#+) [^\n]*\n+(?=\1 |$(?![\s\S]))/m, `${id} ${locale}`)
    }
    assert.equal(filled.match(/^#+ /gm).length, empty.match(/^#+ /gm).length + 1, `${id} ${locale}`)
  }
})

test('a project without a description keeps its name', async () => {
  const template = await builtIn('project-lead', 'en')
  assert.match(templateMemory(template, { name: ' Recipe\n site ', answer: '' }), /\n## This project\n\nName: Recipe site\n\n## Project directory\n/)
  const first = defaultCwd => templateFirstMessage(template, { name: 'Recipe site', answer: '', defaultCwd })
  assert.match(first('/srv/recipes'), /^Look through the project folder of “Recipe site” first/)
  // Without a folder the message doesn't start with one.
  assert.match(first(' '), /^Let's talk about the project “Recipe site” first/)
  assert.doesNotMatch(first(' '), /folder/)
})

test('a template with its answer inside a list or a sentence works as before', () => {
  const template = { asksName: false, field: { id: 'extra', required: false }, memory: '# Check\n\n- Disks\n- Also: {{extra}}\n\nWrite {{other}} as it is.\n' }
  assert.equal(templateMemory(template, { name: '', answer: 'nginx' }), '# Check\n\n- Disks\n- Also: nginx\n\nWrite {{other}} as it is.\n')
  assert.equal(templateMemory(template, { name: '', answer: ' ' }), '# Check\n\n- Disks\n\nWrite {{other}} as it is.\n')
})

test('an ID comes from the Latin part of a name, if there is enough of it', () => {
  for (const [name, id] of [
    ['Website redesign', 'website-redesign'], ['Tidepool 官网', 'tidepool'], ['Café Müller!', 'cafe-muller'],
    ['公司官网改版', null], ['2027', null], ['3D 打印', null], ['', null],
    ['An exceptionally long project name that nobody would want to type', 'an-exceptionally-long-project-name-that'],
  ]) assert.equal(agentIdFromName(name), id, name)
})

test('a second project repeats neither the name nor the ID', () => {
  const template = { asksName: true, name: 'Project lead', agentId: 'project-lead' }
  const agents = [{ id: 'main' }, { id: 'Website', displayName: 'Website' }, { id: 'project-lead', displayName: '官网' }]
  assert.deepEqual(templateIdentity(template, 'website', agents), { agentId: 'website-2', displayName: 'website 2' })
  assert.deepEqual(templateIdentity(template, '官网', agents), { agentId: 'project-lead-2', displayName: '官网 2' })
  // An ID that a deleted Agent had isn't listed; Main names it by refusing it.
  assert.equal(templateIdentity(template, '论文', agents, ['project-lead-2']).agentId, 'project-lead-3')
  assert.deepEqual(templateIdentity({ ...template, asksName: false }, '', agents), { agentId: 'project-lead-2', displayName: 'Project lead' })
})
