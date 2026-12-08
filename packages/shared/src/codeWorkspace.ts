import { AGENT_FILES_DOCUMENT } from './codeFileTarget';
import { isCoreNodeId } from './nodeIdentity';

/** URI authority of a persisted workspace kept by Main, not on a Node (no master Node). */
export const CODE_WORKSPACE_AUTHORITY = 'workspace';

export function codeWorkspaceFilename(nodeId: string): string {
  if (!isCoreNodeId(nodeId)) throw new Error('Invalid Code Node identity.');
  return `node-${encodeURIComponent(nodeId)}.code-workspace`;
}

/** Read the Node identity even when its persisted workspace has no folder roots. */
export function codeWorkspaceNode(path: string): string | undefined {
  const name = path.split('/').pop() || '';
  if (!name.startsWith('node-') || !name.endsWith('.code-workspace')) return undefined;
  try {
    const nodeId = decodeURIComponent(name.slice(5, -'.code-workspace'.length));
    return isCoreNodeId(nodeId) ? nodeId : undefined;
  } catch { return undefined; }
}

type WorkspaceUriLike = { scheme: string; authority: string; path: string };

/**
 * The name of a `foxwarm://workspace/<name>` workspace, decoded once like every Foxwarm URI
 * path segment, or undefined for any other URI. It is never a folder root.
 */
export function codeWorkspaceDocumentName(uri: WorkspaceUriLike): string | undefined {
  if (uri.scheme !== 'foxwarm' || uri.authority !== CODE_WORKSPACE_AUTHORITY) return undefined;
  const segments = uri.path.split('/').filter(Boolean);
  if (segments.length !== 1) return undefined;
  let name: string;
  try { name = decodeURIComponent(segments[0]); } catch { return undefined; }
  return name === AGENT_FILES_DOCUMENT || codeWorkspaceNode(name) ? name : undefined;
}
