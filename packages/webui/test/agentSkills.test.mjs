import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function loadAgentSkills() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/agentSkills.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { groupAgentSkills, skillNameProblem, skillNameConflict, nestedSkill, skillTemplate, skillCreationPlan, createSkill, SkillExistsError } = await loadAgentSkills()

const skill = (name, sourceType, sourceAgent = null, overriddenBy = null) => ({
  name, description: null, sourceType, sourceAgent, runnable: false, access: 'load', overriddenBy, target: null,
})

// The rows of GET /api/agents/{id}/skills for `worker`, which inherits from `shared-base` then `root`.
const catalog = [
  skill('deploy', 'agent-local', 'worker'),
  skill('review', 'agent-local', 'worker'),
  skill('review', 'agent-inherited', 'shared-base', { sourceType: 'agent-local', sourceAgent: 'worker' }),
  skill('notes', 'agent-inherited', 'shared-base'),
  skill('lint', 'agent-inherited', 'root'),
  skill('research', 'shared'),
  skill('advisor', 'global'),
  skill('research', 'global', null, { sourceType: 'shared', sourceAgent: null }),
]

test('skills are grouped by source in resolution order, keeping the server order within a source', () => {
  const groups = groupAgentSkills(catalog, 'worker')
  assert.deepEqual(groups.map(group => [group.kind, group.agent ?? null, group.skills.map(item => item.name)]), [
    ['own', 'worker', ['deploy', 'review']],
    ['inherited', 'shared-base', ['review', 'notes']],
    ['inherited', 'root', ['lint']],
    ['shared', null, ['research']],
    ['builtIn', null, ['advisor', 'research']],
  ])
})

test('own and shared groups are always present; inherited and built-in groups only with skills', () => {
  assert.deepEqual(groupAgentSkills([], 'main').map(group => group.kind), ['own', 'shared'])
  assert.deepEqual(groupAgentSkills([skill('advisor', 'global')], 'main').map(group => group.kind), ['own', 'shared', 'builtIn'])
})

test('a new skill name follows the skill listing rules', () => {
  for (const name of ['research', 'my_skill-2', 'team/research']) assert.equal(skillNameProblem(name), null, name)
  assert.equal(skillNameProblem(''), 'required')
  for (const name of ['my skill', 'a.b', '../x', 'a//b', '/a', 'a/', 'résumé', 'a\\b']) assert.equal(skillNameProblem(name), 'invalid', name)
  for (const name of ['memory', 'team/node_modules', 'build']) assert.equal(skillNameProblem(name), 'reserved', name)
})

test('a same-named skill already in the target, below it or above it is reported', () => {
  assert.equal(skillNameConflict(catalog, 'deploy', 'own'), 'exists')
  assert.equal(skillNameConflict(catalog, 'research', 'shared'), 'exists')
  assert.equal(skillNameConflict(catalog, 'advisor', 'own'), 'overrides')
  assert.equal(skillNameConflict(catalog, 'research', 'own'), 'overrides')
  assert.equal(skillNameConflict(catalog, 'notes', 'shared'), 'overridden')
  assert.equal(skillNameConflict(catalog, 'deploy', 'shared'), 'overridden')
  assert.equal(skillNameConflict(catalog, 'fresh', 'own'), null)
})

test('a skill cannot sit inside another skill in the same place', () => {
  const skills = [skill('team/research', 'agent-local', 'worker'), skill('tools', 'shared'), skill('team', 'agent-inherited', 'base'), skill('docs', 'global')]
  assert.equal(nestedSkill(skills, 'team', 'own'), 'team/research')
  assert.equal(nestedSkill(skills, 'team/research/deep', 'own'), 'team/research')
  assert.equal(nestedSkill(skills, 'tools/lint', 'shared'), 'tools')
  // `/` boundaries: siblings and shared prefixes that aren't folders are fine.
  for (const name of ['team/other', 'teams', 'team-research', 'team/researcher', 'team/research']) assert.equal(nestedSkill(skills, name, 'own'), null, name)
  // Other places never conflict.
  assert.equal(nestedSkill(skills, 'team', 'shared'), null)
  assert.equal(nestedSkill(skills, 'tools/lint', 'own'), null)
  assert.equal(nestedSkill(skills, 'docs/guide', 'shared'), null)
})

test('the template has the frontmatter the catalog reads, with the name quoted', () => {
  assert.equal(skillTemplate('team/research', 'Describe it.'), '---\nname: "team/research"\ndescription: Describe it.\n---\n\n# team/research\n')
  assert.match(skillTemplate('-', 'Describe it.'), /^---\nname: "-"\n/)
})

const physical = { workspace: { nodeId: 'master', path: '/data/agents/worker/skills' }, path: '/data/agents/worker/skills', exists: false }
const store = { workspace: { agentFiles: true, path: '/@skills' }, path: '/@skills', exists: true }

test('creation makes a missing root, then each folder of the name, parents first', () => {
  assert.deepEqual(skillCreationPlan(physical, 'team/research'), {
    directories: ['/data/agents/worker/skills', '/data/agents/worker/skills/team', '/data/agents/worker/skills/team/research'],
    file: { workspace: physical.workspace, path: '/data/agents/worker/skills/team/research/SKILL.md' },
  })
  assert.deepEqual(skillCreationPlan(store, 'research'), { directories: ['/@skills/research'], file: { workspace: store.workspace, path: '/@skills/research/SKILL.md' } })
})

/** A Code file route stand-in: records requests and answers from `reply(operation, path)`. */
function codeRoutes(reply) {
  const requests = []
  const request = async (url, init) => {
    const parsed = new URL(url, 'http://fixture')
    const operation = parsed.pathname.split('/').at(-1)
    const path = parsed.searchParams.get('path') ?? parsed.searchParams.get('agentFiles')
    requests.push({ operation, method: init.method, query: Object.fromEntries(parsed.searchParams), body: init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body })
    const [status, payload] = reply(operation, path) || [200, { success: true }]
    return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
  }
  return { requests, request }
}

test('creation on master writes SKILL.md without overwriting, through Code’s Node file routes', async () => {
  const routes = codeRoutes(operation => operation === 'create-directory' ? [409, { error: 'Path already exists', code: 'FileExists' }] : null)
  const location = await createSkill('api', physical, 'research', 'text', routes.request)
  assert.deepEqual(location, { workspace: physical.workspace, path: '/data/agents/worker/skills/research/SKILL.md' })
  assert.deepEqual(routes.requests.map(row => [row.operation, row.method, row.query]), [
    ['create-directory', 'POST', { nodeId: 'master', path: '/data/agents/worker/skills' }],
    ['create-directory', 'POST', { nodeId: 'master', path: '/data/agents/worker/skills/research' }],
    ['write-file', 'PUT', { nodeId: 'master', path: '/data/agents/worker/skills/research/SKILL.md', create: 'true', overwrite: 'false' }],
  ])
  assert.equal(routes.requests.at(-1).body, 'text')
})

test('creation in the Agent files workspace names paths with agentFiles', async () => {
  const routes = codeRoutes(() => null)
  await createSkill('api', store, 'research', 'text', routes.request)
  assert.deepEqual(routes.requests.map(row => row.query), [{ agentFiles: '/@skills/research' }, { agentFiles: '/@skills/research/SKILL.md', create: 'true', overwrite: 'false' }])
})

test('an existing SKILL.md is reported as such; other refusals keep the server text', async () => {
  const exists = codeRoutes(operation => operation === 'write-file' ? [409, { error: 'File exists', code: 'FileExists' }] : null)
  await assert.rejects(createSkill('api', store, 'research', 'text', exists.request), error => error instanceof SkillExistsError)
  const quota = codeRoutes(operation => operation === 'write-file' ? [413, { error: 'Agent files are over quota.', code: 'PayloadTooLarge' }] : null)
  await assert.rejects(createSkill('api', store, 'research', 'text', quota.request), error => !(error instanceof SkillExistsError) && error.message === 'Agent files are over quota.')
  const denied = codeRoutes(operation => operation === 'create-directory' ? [403, { error: 'Permission denied', code: 'NoPermissions' }] : null)
  await assert.rejects(createSkill('api', store, 'research', 'text', denied.request), /Permission denied/)
  assert.equal(denied.requests.length, 1)
})
