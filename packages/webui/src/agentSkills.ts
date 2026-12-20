// Management › Agents › Skills: the skills an Agent resolves, from `GET /api/agents/{id}/skills`,
// grouped by where they come from, and creation of a new skill through Code's file routes.
import type { CodeFolderTarget } from '../../shared/src/codeFileTarget'

export type AgentSkillSource = 'agent-local' | 'agent-inherited' | 'shared' | 'global'

/** Whether the Agent's rules let it see and use the skill: not at all, load only, or load and run. */
export type AgentSkillAccess = 'hidden' | 'load' | 'run'

/** A file or folder in Code: the workspace folder to open and the path inside it. */
export type AgentSkillLocation = { workspace: CodeFolderTarget; path: string }

export type AgentSkill = {
  name: string
  description: string | null
  sourceType: AgentSkillSource
  /** The Agent whose folder holds the skill; null for shared and built-in skills. */
  sourceAgent: string | null
  runnable: boolean
  access: AgentSkillAccess
  /** The same-named skill that wins over this one, or null when this one is used. */
  overriddenBy: { sourceType: AgentSkillSource; sourceAgent: string | null } | null
  /** The skill's `SKILL.md` in Code; null for built-in skills, which are read-only. */
  target: AgentSkillLocation | null
}

/** A skills folder that new skills are created in; `path` is the folder itself. */
export type AgentSkillRoot = AgentSkillLocation & { exists: boolean }

export type AgentSkillCatalog = { skills: AgentSkill[]; local: AgentSkillRoot; shared: AgentSkillRoot }

export type AgentSkillGroup =
  | { kind: 'own'; agent: string; skills: AgentSkill[] }
  | { kind: 'inherited'; agent: string; skills: AgentSkill[] }
  | { kind: 'shared'; skills: AgentSkill[] }
  | { kind: 'builtIn'; skills: AgentSkill[] }

/** Where a new skill goes: the Agent's own folder or the installation's shared one. */
export type SkillCreationTarget = 'own' | 'shared'

/**
 * The skills in resolution order: the Agent's own, each inherited Agent's (nearest first),
 * shared, then built in. The own and shared groups are always present so they can offer
 * creation; an inherited or built-in group appears only with skills. The server lists skills in
 * that order, sorted by name within a source; the order is kept.
 */
export function groupAgentSkills(skills: AgentSkill[], agentId: string): AgentSkillGroup[] {
  const own: AgentSkill[] = []
  const inherited = new Map<string, AgentSkill[]>()
  const shared: AgentSkill[] = []
  const builtIn: AgentSkill[] = []
  for (const skill of skills) {
    if (skill.sourceType === 'shared') shared.push(skill)
    else if (skill.sourceType === 'global') builtIn.push(skill)
    else if (skill.sourceType === 'agent-local') own.push(skill)
    else {
      const agent = skill.sourceAgent || ''
      inherited.set(agent, [...(inherited.get(agent) || []), skill])
    }
  }
  return [
    { kind: 'own', agent: agentId, skills: own },
    ...[...inherited].map(([agent, items]) => ({ kind: 'inherited' as const, agent, skills: items })),
    { kind: 'shared', skills: shared },
    ...(builtIn.length ? [{ kind: 'builtIn' as const, skills: builtIn }] : []),
  ]
}

/** Which group a skill, or the source overriding one, belongs to for the inspected Agent. */
export function skillSourceKind(source: { sourceType: AgentSkillSource }): AgentSkillGroup['kind'] {
  if (source.sourceType === 'shared') return 'shared'
  if (source.sourceType === 'global') return 'builtIn'
  return source.sourceType === 'agent-local' ? 'own' : 'inherited'
}

const RANK: Record<AgentSkillGroup['kind'], number> = { own: 0, inherited: 1, shared: 2, builtIn: 3 }

// Directory names the skill listing never descends into; a skill can't be named after one.
const SKIPPED = new Set(['.git', 'build', 'dist', 'memory', 'node_modules', '__pycache__'])
const SEGMENT = /^[A-Za-z0-9_-]+$/

export type SkillNameProblem = 'required' | 'invalid' | 'reserved'

/** Checks a new skill's name as the skill listing reads it: `/`-separated letters, digits, `-` and `_`. */
export function skillNameProblem(name: string): SkillNameProblem | null {
  if (!name) return 'required'
  const segments = name.split('/')
  if (!segments.every(segment => SEGMENT.test(segment))) return 'invalid'
  if (segments.some(segment => SKIPPED.has(segment))) return 'reserved'
  return null
}

/**
 * How a new skill relates to an existing one with the same name: already in the chosen place,
 * overriding one below it, or overridden by one above it for this Agent.
 */
export function skillNameConflict(skills: AgentSkill[], name: string, target: SkillCreationTarget): 'exists' | 'overrides' | 'overridden' | null {
  const rank = RANK[target]
  let result: 'overrides' | 'overridden' | null = null
  for (const skill of skills) {
    if (skill.name !== name) continue
    const kind = skillSourceKind(skill)
    if (kind === target) return 'exists'
    if (RANK[kind] < rank) result = 'overridden'
    else if (result === null) result = 'overrides'
  }
  return result
}

/**
 * The skill in the chosen place that a new one would sit inside, or that would sit inside it: a
 * skill folder can't hold another skill, so `team` and `team/research` can't both exist in one
 * place. Skills in other places don't matter.
 */
export function nestedSkill(skills: AgentSkill[], name: string, target: SkillCreationTarget): string | null {
  for (const skill of skills) {
    if (skillSourceKind(skill) !== target) continue
    if (skill.name.startsWith(name + '/') || name.startsWith(skill.name + '/')) return skill.name
  }
  return null
}

/**
 * The `SKILL.md` a new skill starts with. The name is quoted: a valid name such as `-` isn't a
 * YAML string on its own, and the quotes need no escaping for the characters a name may use.
 */
export function skillTemplate(name: string, description: string): string {
  return `---\nname: "${name}"\ndescription: ${description}\n---\n\n# ${name}\n`
}

const join = (root: string, relative: string) => `${root.replace(/\/+$/, '')}/${relative}`

/**
 * The folders to create, parents first, and the `SKILL.md` to write for a new skill. Code's
 * physical file routes need each parent to exist; the Agent store accepts the same sequence.
 */
export function skillCreationPlan(root: AgentSkillRoot, name: string): { directories: string[]; file: AgentSkillLocation } {
  const segments = name.split('/')
  const directories = [...(root.exists ? [] : [root.path]), ...segments.map((_, index) => join(root.path, segments.slice(0, index + 1).join('/')))]
  return { directories, file: { workspace: root.workspace, path: join(root.path, `${name}/SKILL.md`) } }
}

/** The query naming a path in Code's file routes, in the Agent files workspace or on a Node. */
export function codeFileQuery(workspace: CodeFolderTarget, path: string): Record<string, string> {
  return workspace.agentFiles ? { agentFiles: path } : { nodeId: workspace.nodeId, path }
}

export class SkillExistsError extends Error {}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Creates the skill's folders and its `SKILL.md`, which must not exist yet. An existing folder is
 * kept, so a folder left without `SKILL.md` can still become a skill.
 */
export async function createSkill(apiBase: string, root: AgentSkillRoot, name: string, content: string, request: FetchLike = fetch): Promise<AgentSkillLocation> {
  const plan = skillCreationPlan(root, name)
  const failure = async (response: Response) => {
    const payload = await response.json().catch(() => ({}))
    return { code: typeof payload.code === 'string' ? payload.code : '', message: String(payload.error || payload.message || `HTTP ${response.status}`) }
  }
  for (const directory of plan.directories) {
    const response = await request(`${apiBase}/vscode-web/fs/create-directory?${new URLSearchParams(codeFileQuery(root.workspace, directory))}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    if (response.ok) continue
    const error = await failure(response)
    if (error.code !== 'FileExists') throw new Error(error.message)
  }
  const params = new URLSearchParams({ ...codeFileQuery(root.workspace, plan.file.path), create: 'true', overwrite: 'false' })
  const response = await request(`${apiBase}/vscode-web/fs/write-file?${params}`, { method: 'PUT', body: new TextEncoder().encode(content) })
  if (!response.ok) {
    const error = await failure(response)
    if (error.code === 'FileExists') throw new SkillExistsError(error.message)
    throw new Error(error.message)
  }
  return plan.file
}
