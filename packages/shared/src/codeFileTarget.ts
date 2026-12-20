import { isCoreNodeId } from './nodeIdentity';

/** Code's file owner. Agent files are served by Main for the current tenant, without a Node. */
export type CodeFileOwner = { nodeId: string; agentFiles?: false } | { agentFiles: true; nodeId?: never };
export type CodeFolderTarget = CodeFileOwner & { path: string };
export const AGENT_FILES_WORKSPACE = '@agent';
export const AGENT_FILES_AUTHORITY = 'agent-files';
export const AGENT_FILES_DOCUMENT = 'agent-files.code-workspace';

export function codeWorkspaceKey(owner: CodeFileOwner): string {
  return owner.agentFiles ? AGENT_FILES_WORKSPACE : owner.nodeId;
}

export function codeFileUri(target: CodeFolderTarget): string {
  if (!target.path.startsWith('/') || (!target.agentFiles && !isCoreNodeId(target.nodeId))) throw new Error('Invalid Code file target.');
  const authority = target.agentFiles ? AGENT_FILES_AUTHORITY : `node+${encodeURIComponent(target.nodeId)}`;
  return `foxwarm://${authority}${target.path.split('/').map(encodeURIComponent).join('/')}`;
}
