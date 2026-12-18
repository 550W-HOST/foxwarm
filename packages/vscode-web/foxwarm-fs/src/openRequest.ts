import type { CodeFileOwner } from '../../../shared/src/codeFileTarget';
import { isCoreNodeId } from '../../../shared/src/nodeIdentity';
export type FoxwarmOpenRequest = CodeFileOwner & (
  | { kind: 'addFolder'; path: string }
  | { kind: 'openFile'; path: string; cwd?: string; startLine?: number; startColumn?: number; endLine?: number }
)
export type NormalizedFoxwarmOpenRequest = FoxwarmOpenRequest

export function normalizeFoxwarmAbsolutePath(value: unknown, preserveSpacing = false): string {
  if (typeof value !== 'string') {
    throw new Error('Foxwarm path must be a string.')
  }
  const trimmed = preserveSpacing ? value : value.trim()
  if (!trimmed.startsWith('/') || trimmed.includes('\0')) {
    throw new Error('Foxwarm path must be an absolute POSIX path.')
  }

  const segments: string[] = []
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}

function normalizeLine(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!Number.isInteger(value) || Number(value) < 1) {
    throw new Error(`${label} must be a positive integer.`)
  }
  return Number(value)
}

export function normalizeFoxwarmOpenRequest(value: unknown): NormalizedFoxwarmOpenRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Foxwarm open request.')
  }
  const request = value as Record<string, unknown>
  if (request.agentFiles === true ? request.nodeId !== undefined : !isCoreNodeId(request.nodeId)) {
    throw new Error('Foxwarm node id is invalid.')
  }
  const owner: CodeFileOwner = request.agentFiles === true ? { agentFiles: true } : { nodeId: request.nodeId as string }
  const path = normalizeFoxwarmAbsolutePath(request.path, owner.agentFiles)

  if (request.kind === 'addFolder') {
    return { kind: 'addFolder', ...owner, path }
  }
  if (request.kind === 'openFile') {
    const startLine = normalizeLine(request.startLine, 'startLine')
    const startColumn = normalizeLine(request.startColumn, 'startColumn')
    const endLine = normalizeLine(request.endLine, 'endLine')
    if (startColumn !== undefined && startLine === undefined) {
      throw new Error('startColumn requires startLine.')
    }
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new Error('endLine must not be before startLine.')
    }
    return {
      kind: 'openFile',
      ...owner,
      path,
      ...(request.cwd !== undefined ? { cwd: normalizeFoxwarmAbsolutePath(request.cwd, owner.agentFiles) } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(startColumn !== undefined ? { startColumn } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }
  throw new Error('Unsupported Foxwarm open request kind.')
}
