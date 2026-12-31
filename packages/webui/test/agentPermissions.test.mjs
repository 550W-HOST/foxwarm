// Permission presets and copies (agentPermissions.ts), what New agent submits (agentCreation.ts, createAgent.ts)
// and the cleanup order of temporary Agents (temporaryAgents.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const source = path => fileURLToPath(new URL(`../src/${path}`, import.meta.url))
const bundle = await build({
  stdin: {
    contents: `export * from ${JSON.stringify(source('agentPermissions.ts'))}; export * from ${JSON.stringify(source('agentCreation.ts'))}; export * from ${JSON.stringify(source('createAgent.ts'))}; export * from ${JSON.stringify(source('temporaryAgents.ts'))}`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
})
const { PERMISSION_TEMPLATES, hasOwnLayer, describeAgentRules, chosenRules, uncopiedAncestors, rulesNamingAgent, refusesWholeNode, buildAgentCreationBody, createAgent, createAgentAndRefresh, AgentPartlyCreatedError, AgentCreationUnknownError, cleanableAgents, cleanUpAgents } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const template = async name => JSON.parse(await readFile(new URL(`../../../skills/agent-management/references/memory-templates/${name}.rules.json`, import.meta.url), 'utf8'))
const deny = { id: 'rest', action: 'deny', reason: 'Nothing else.' }
const agent = (id, rules = [], creatorChain = [id]) => ({ id, rules, creatorChain })

test('presets are the packaged agent-management templates', async () => {
  assert.deepEqual(PERMISSION_TEMPLATES.restrictedWorker, await template('restricted-worker'))
  assert.deepEqual(PERMISSION_TEMPLATES.channelAssistant, await template('channel-assistant'))
})

test('a layer that denies a whole Node is recognised without being equal to a preset', () => {
  const { readOnly, restrictedWorker, channelAssistant } = PERMISSION_TEMPLATES
  const refuses = (rules, node = 'master') => refusesWholeNode(rules, node)
  assert.deepEqual([readOnly, restrictedWorker, channelAssistant].map(rules => refuses(rules)), [false, true, true])
  assert.deepEqual([restrictedWorker, channelAssistant].map(rules => refuses(rules, 'studio')), [false, false])
  // Another reason, another rule before it, and the other ways to write it.
  assert.equal(refuses([{ ...restrictedWorker[0], reason: 'Not here.' }, ...restrictedWorker.slice(1)]), true)
  assert.equal(refuses([{ tool: 'mcp:files/*', action: 'deny' }, ...restrictedWorker]), true)
  assert.equal(refuses([{ node: 'master', action: 'deny' }]), true)
  assert.equal(refuses([{ match: { targetNode: { oneOf: ['attic', 'master'] } }, action: 'deny' }]), true)
  assert.equal(refuses([{ match: { targetNode: 'master' }, action: 'deny' }]), true)
  assert.equal(refuses([{ tool: { source: 'node' }, action: 'deny' }]), true)
  assert.equal(refuses([{ node: '*', action: 'deny' }]), true)
  assert.equal(refuses([{ node: 'stu*', action: 'deny' }], 'studio'), true)
  assert.equal(refuses([{ tool: { source: 'node' }, node: { exact: 'master' }, action: 'deny' }]), true)
  // Not a refusal of the whole Node: switched off, narrower, or admitted before.
  assert.equal(refuses([{ ...restrictedWorker[0], enabled: false }]), false)
  assert.equal(refuses([{ ...restrictedWorker[0], path: { allWithin: '/etc' } }]), false)
  assert.equal(refuses([{ ...restrictedWorker[0], tool: { source: 'node', name: 'exec' } }]), false)
  assert.equal(refuses([{ tool: { source: 'node' }, node: { current: true }, action: 'allow' }, restrictedWorker[0]]), false)
  assert.equal(refuses([{ tool: { source: 'node', name: ['read', 'edit', 'write', 'exec'] }, node: { exact: 'master' }, action: 'allow' }, { node: { exact: 'master' }, action: 'deny' }]), false)
  assert.equal(refuses([{ tool: 'exec', action: 'ask' }, { node: '*', action: 'deny' }]), false)
  // What was admitted before has to be plain, and about this Node and its files or commands.
  assert.equal(refuses([{ tool: { source: 'node', name: 'exec' }, node: { exact: 'studio' }, action: 'allow' }, { node: '*', action: 'deny' }]), true)
  assert.equal(refuses([{ tool: { source: 'node', name: 'browser_open' }, action: 'allow' }, { node: '*', action: 'deny' }]), true)
  // Anything it can't tell counts as no refusal, as does an allowlist that never mentions a Node.
  assert.equal(refuses([{ match: { targetNode: '*' }, action: 'deny' }]), false)
  assert.equal(refuses([{ tool: 'exec', node: 'master', action: 'deny' }]), false)
  assert.equal(refuses([{ tool: 'task', action: 'allow' }, { action: 'deny' }]), false)
})

test('a layer is recognised as a preset whatever its key order, else by what it admits', () => {
  const reordered = PERMISSION_TEMPLATES.restrictedWorker.map(rule => Object.fromEntries(Object.entries(rule).reverse()))
  assert.equal(describeAgentRules(agent('a', reordered)).template, 'restrictedWorker')
  assert.equal(describeAgentRules(agent('a', PERMISSION_TEMPLATES.restrictedWorker.slice(1))).kind, 'allowlist')
  assert.deepEqual(describeAgentRules(agent('a')), { kind: 'none' })
  assert.deepEqual(describeAgentRules(agent('a', [{ action: 'deny', tool: 'x' }])), { kind: 'narrowed', count: 1 })
  assert.deepEqual(describeAgentRules({ id: 'a', rules: { script: 's' }, expandedRules: [{ action: 'allow' }, deny] }), { kind: 'allowlist', count: 2 })
  assert.deepEqual(describeAgentRules({ ...agent('a'), rulesError: 'bad' }), { kind: 'invalid' })
  // A script is a layer of its own even while it generates nothing.
  const script = { id: 'a', rules: { script: 'return []' }, expandedRules: [] }
  assert.equal(hasOwnLayer(script), true)
  assert.deepEqual(describeAgentRules(script), { kind: 'generatesNone' })
  assert.deepEqual([hasOwnLayer(agent('a')), hasOwnLayer({ id: 'a' }), hasOwnLayer(undefined)], [false, false, false])
})

test('a copied layer keeps its stored form; an unfinished or unusable choice has none', () => {
  const script = { script: 'return []', data: { a: 1 } }
  assert.equal(chosenRules({ preset: 'agent', source: { ...agent('s'), rules: script } }), script)
  assert.equal(chosenRules({ preset: 'agent', source: null }), null)
  assert.equal(chosenRules({ preset: 'agent', source: { ...agent('bad', [{}]), rulesError: 'bad' } }), null)
  assert.equal(chosenRules({ preset: '', source: null }), null)
  assert.deepEqual(chosenRules({ preset: 'custom', source: null }), [])
})

test('only ancestors with rules that the target lacks are reported as uncopied', () => {
  const agents = [agent('root', [deny]), agent('lead', [], ['root', 'lead']), agent('mid', [deny], ['root', 'lead', 'mid']), agent('worker', [deny], ['root', 'lead', 'mid', 'worker'])]
  assert.deepEqual(uncopiedAncestors(agents[3], agents), ['root', 'mid'])
  assert.deepEqual(uncopiedAncestors(agents[3], agents, agent('sibling', [], ['root', 'sibling'])), ['mid'])
  // The target's own layer is being replaced, so it is missing from the result.
  assert.deepEqual(uncopiedAncestors(agents[3], agents, agents[2]), ['mid'])
  assert.deepEqual(uncopiedAncestors(agents[0], agents), [])
  // `lead` has no layer until it stores a script, whatever that generates.
  assert.deepEqual(uncopiedAncestors(agents[3], agents.map(item => item.id === 'lead' ? { ...item, rules: { script: 'return []' }, expandedRules: [] } : item)), ['root', 'lead', 'mid'])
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
    { id: 'exact', action: 'deny', match: { session: { oneOf: ['worker/main'] } } },
    { id: 'exact-bare', action: 'deny', match: { session: '0712_ab' } },
    // match.session takes no wildcards, so these name nobody.
    { id: 'not-a-pattern', action: 'deny', match: { session: 'work*' } },
    { id: 'not-a-pattern-either', action: 'deny', match: { session: 'worker/*' } },
  ]
  assert.deepEqual(rulesNamingAgent(rules, 'worker'), ['by-agent', 'in-list', 'one-of', 'session', 'glob', 'rule-6', 'exact'])
  assert.deepEqual(rulesNamingAgent(rules, 'main'), ['bare', 'exact-bare'])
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
  // No answer from Main leaves open whether it was created.
  for (const fails of [async () => { throw new TypeError('Failed to fetch') }, async () => new Response('<html>Bad gateway</html>', { status: 502 }), async () => new Response('{"error":"Bad gateway"}', { status: 502 })]) {
    t.mock.method(globalThis, 'fetch', fails)
    await assert.rejects(createAgent({ agentId: 'a', settings }), AgentCreationUnknownError)
    // Lists that can't be read either don't hide that.
    await assert.rejects(createAgentAndRefresh({ agentId: 'a', settings }, () => [Promise.reject(new Error('Offline'))]), AgentCreationUnknownError)
  }
  answer(201, { success: true, agentId: 'a', sessionId: 'a/main' })
  assert.equal(await createAgentAndRefresh({ agentId: 'a', settings }, () => [Promise.reject(new Error('Offline'))]), 'a/main')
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

test('cleanup deletes on Main\'s condition, goes on after a failure and returns what remains with the reason', async t => {
  const answers = { a: [409, { error: 'x', code: 'AGENT_NOT_FINISHED' }], b: [409, { error: 'b has active sessions' }], c: [200, {}], gone: [404, { error: 'not found' }] }
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const id = String(url).split('/').at(-1)
    bodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify(answers[id][1]), { status: answers[id][0] })
  })
  const progress = []
  const failures = await cleanUpAgents(['a', 'b', 'c', 'gone'].map(id => temp(id)), current => progress.push(current))
  assert.deepEqual(progress, [1, 2, 3, 4])
  assert.deepEqual(failures.map(item => [item.agent.id, item.reason]), [['a', 'It is working again.'], ['b', 'b has active sessions']])
  assert.ok(bodies.every(body => body.finishedTemporaryOnly === true))
  assert.deepEqual(bodies.map(body => body.confirmAgentId), ['a', 'b', 'c', 'gone'])
  // One Agent deleted from its settings carries no condition.
  await cleanUpAgents([temp('c')], () => {}, false)
  assert.deepEqual(bodies.at(-1), { confirmAgentId: 'c' })
})
