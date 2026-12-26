// Permission presets and copies (agentPermissions.ts), what New agent submits (agentCreation.ts)
// and the cleanup order of temporary Agents (temporaryAgents.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }

const source = path => fileURLToPath(new URL(`../src/${path}`, import.meta.url))
const bundle = await build({
  stdin: {
    contents: `export * from ${JSON.stringify(source('agentPermissions.ts'))}; export * from ${JSON.stringify(source('agentCreation.ts'))}; export * from ${JSON.stringify(source('temporaryAgents.ts'))}`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
})
const { PERMISSION_TEMPLATES, describeAgentRules, chosenRules, uncopiedAncestors, rulesNamingAgent, buildAgentCreationBody, createAgent, AgentPartlyCreatedError, cleanableAgents, cleanUpAgents } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const template = async name => JSON.parse(await readFile(new URL(`../../../skills/agent-management/references/memory-templates/${name}.rules.json`, import.meta.url), 'utf8'))
const deny = { id: 'rest', action: 'deny', reason: 'Nothing else.' }
const agent = (id, rules = [], creatorChain = [id]) => ({ id, rules, creatorChain })

test('presets are the packaged agent-management templates', async () => {
  assert.deepEqual(PERMISSION_TEMPLATES.restrictedWorker, await template('restricted-worker'))
  assert.deepEqual(PERMISSION_TEMPLATES.channelAssistant, await template('channel-assistant'))
})

test('a layer is recognised as a preset whatever its key order, else by what it admits', () => {
  const reordered = PERMISSION_TEMPLATES.restrictedWorker.map(rule => Object.fromEntries(Object.entries(rule).reverse()))
  assert.equal(describeAgentRules(agent('a', reordered)).template, 'restrictedWorker')
  assert.equal(describeAgentRules(agent('a', PERMISSION_TEMPLATES.restrictedWorker.slice(1))).kind, 'allowlist')
  assert.deepEqual(describeAgentRules(agent('a')), { kind: 'none' })
  assert.deepEqual(describeAgentRules(agent('a', [{ action: 'deny', tool: 'x' }])), { kind: 'narrowed', count: 1 })
  assert.deepEqual(describeAgentRules({ id: 'a', rules: { script: 's' }, expandedRules: [{ action: 'allow' }, deny] }), { kind: 'allowlist', count: 2 })
  assert.deepEqual(describeAgentRules({ ...agent('a'), rulesError: 'bad' }), { kind: 'invalid' })
})

test('a copied layer keeps its stored form; an unfinished or unusable choice has none', () => {
  const script = { script: 'return []', data: { a: 1 } }
  const agents = [{ ...agent('s'), rules: script }, { ...agent('bad', [{}]), rulesError: 'bad' }]
  assert.equal(chosenRules({ preset: 'agent', sourceAgent: 's' }, agents), script)
  assert.equal(chosenRules({ preset: 'agent', sourceAgent: '' }, agents), null)
  assert.equal(chosenRules({ preset: 'agent', sourceAgent: 'bad' }, agents), null)
  assert.equal(chosenRules({ preset: '', sourceAgent: '' }, agents), null)
  assert.deepEqual(chosenRules({ preset: 'custom', sourceAgent: '' }, agents), [])
})

test('only ancestors with rules that the target lacks are reported as uncopied', () => {
  const agents = [agent('root', [deny]), agent('lead', [], ['root', 'lead']), agent('mid', [deny], ['root', 'lead', 'mid']), agent('worker', [deny], ['root', 'lead', 'mid', 'worker'])]
  assert.deepEqual(uncopiedAncestors(agents[3], agents), ['root', 'mid'])
  assert.deepEqual(uncopiedAncestors(agents[3], agents, agent('sibling', [], ['root', 'sibling'])), ['mid'])
  // The target's own layer is being replaced, so it is missing from the result.
  assert.deepEqual(uncopiedAncestors(agents[3], agents, agents[2]), ['mid'])
  assert.deepEqual(uncopiedAncestors(agents[0], agents), [])
})

test('installation rules name an Agent by its ID or its Sessions', () => {
  const rules = [
    { id: 'by-agent', action: 'deny', agent: 'worker' },
    { id: 'in-list', action: 'deny', agent: ['lead', 'worker'] },
    { id: 'one-of', action: 'deny', match: { agent: { oneOf: ['worker'] } } },
    { id: 'session', action: 'deny', session: 'worker/main' },
    { id: 'glob', action: 'allow', session: ['work*'] },
    { action: 'ask', op: 'env.exec', agent: 'worker' },
    { id: 'disabled', enabled: false, action: 'deny', agent: 'worker' },
    { id: 'everyone', action: 'deny', tool: 'x' },
    { id: 'every-session', action: 'deny', session: '*' },
    { id: 'other', action: 'deny', agent: 'lead' },
    { id: 'similar', action: 'deny', session: 'worker-2/main' },
    { id: 'other-session', action: 'deny', agent: 'lead', session: 'worker/main' },
    { id: 'bare', action: 'deny', session: '0712_ab' },
  ]
  assert.deepEqual(rulesNamingAgent(rules, 'worker'), ['by-agent', 'in-list', 'one-of', 'session', 'glob', 'rule-6'])
  assert.deepEqual(rulesNamingAgent(rules, 'main'), ['bare'])
})

test('creation sends only what was chosen', () => {
  const settings = { displayName: null, description: null, inheritAgent: null, defaultNode: null, defaultCwd: null }
  assert.deepEqual(buildAgentCreationBody({ agentId: ' notes ', settings, copySkills: [], rules: [], editRules: true }), { agentId: 'notes' })
  assert.deepEqual(buildAgentCreationBody({ agentId: 'notes', settings: { ...settings, defaultNode: 'box' }, copyMemoryFrom: 'main', copySkills: [{ agent: 'main', name: 'lint' }], rules: [deny] }),
    { agentId: 'notes', defaultNode: 'box', copyMemoryFrom: 'main', copySkills: [{ agent: 'main', name: 'lint' }], rules: [deny] })
})

test('a creation that stopped halfway is told apart from one that failed', async t => {
  const settings = { displayName: null, description: null, inheritAgent: null, defaultNode: null, defaultCwd: null }
  const answer = (status, body) => t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status }))
  answer(409, { error: 'Copy failed.', sessionId: null, agentCreated: true })
  await assert.rejects(createAgent({ agentId: 'a', settings }), error => error instanceof AgentPartlyCreatedError && error.agentId === 'a' && error.message === 'Copy failed.')
  answer(409, { error: 'Frozen.' })
  await assert.rejects(createAgent({ agentId: 'a', settings }), error => !(error instanceof AgentPartlyCreatedError) && error.message === 'Frozen.')
  answer(201, { success: true, agentId: 'a', sessionId: 'a/main' })
  assert.equal(await createAgent({ agentId: 'a', settings }), 'a/main')
})

const temp = (id, more = {}) => ({ id, temporary: true, archived: true, createdBy: 'main', inherit: null, ...more })

test('cleanup deletes dependents first and leaves out Agents something else needs', () => {
  const agents = [
    { id: 'main' },
    temp('parent'), temp('child', { createdBy: 'parent' }), temp('reader', { inherit: 'child' }),
    temp('busy-parent'), temp('running', { createdBy: 'busy-parent', archived: false }),
    temp('grand', { createdBy: 'main' }), temp('between', { createdBy: 'grand' }), { id: 'kept', createdBy: 'between' },
    { id: 'ordinary', archived: true },
    temp('empty', { archived: false, sessionCount: 0 }), temp('working', { archived: false, sessionCount: 1 }),
  ]
  assert.deepEqual(cleanableAgents(agents).map(item => item.id), ['reader', 'child', 'parent', 'empty'])
})

test('cleanup rechecks the Agents, goes on after a failure and returns what remains with the reason', async () => {
  const agents = ['a', 'b', 'c', 'gone'].map(id => temp(id))
  const removed = []
  const remove = async id => { if (id === 'b') throw new Error('b has active sessions'); removed.push(id) }
  const read = async () => [temp('a', { archived: false, sessionCount: 1 }), temp('b'), temp('c')]
  const progress = []
  const failures = await cleanUpAgents(agents, current => progress.push(current), { read, remove })
  assert.deepEqual(progress, [1, 2, 3, 4])
  assert.deepEqual(failures.map(item => item.agent.id), ['a', 'b'])
  assert.equal(failures[1].reason, 'b has active sessions')
  assert.deepEqual(removed, ['c', 'gone'])
  // One Agent deleted from its settings needs no recheck.
  assert.deepEqual(await cleanUpAgents([temp('a')], () => {}, { finishedOnly: false, remove }), [])
  await assert.rejects(cleanUpAgents(agents, () => {}, { read: async () => { throw new Error('offline') }, remove }), /offline/)
})
