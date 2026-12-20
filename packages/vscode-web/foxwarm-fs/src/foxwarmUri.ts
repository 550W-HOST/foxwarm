import { AGENT_FILES_AUTHORITY, type CodeFileOwner } from '../../../shared/src/codeFileTarget';
import { isCoreNodeId } from '../../../shared/src/nodeIdentity';
export type FoxwarmUriTarget = {
  namespace: 'node';
  nodeId: string;
  realPath: string;
};

type UriLike = {
  scheme: string;
  authority: string;
  path: string;
  toString(skipEncoding?: boolean): string;
};

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseFoxwarmUri(uri: UriLike): FoxwarmUriTarget {
  if (uri.scheme !== 'foxwarm') {
    throw new Error(`Unsupported URI scheme \`${uri.scheme}\`; expected \`foxwarm\`.`);
  }

  if (uri.authority.startsWith('node+')) {
    const nodeId = decodePathSegment(uri.authority.slice('node+'.length));
    if (!nodeId) {
      throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
    }
    const realPathSegments = uri.path.split('/').filter(Boolean).map(decodePathSegment);
    return {
      namespace: 'node',
      nodeId,
      realPath: `/${realPathSegments.join('/')}`,
    };
  }

  if (uri.authority !== 'node') {
    throw new Error(`Unsupported foxwarm URI authority \`${uri.authority}\`; expected \`node+<nodeId>\`.`);
  }

  const rawSegments = uri.path.split('/').filter(Boolean);
  if (rawSegments.length === 0) {
    throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
  }

  const nodeId = decodePathSegment(rawSegments[0]);
  if (!nodeId) {
    throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
  }

  const realPathSegments = rawSegments.slice(1).map(decodePathSegment);
  const realPath = `/${realPathSegments.join('/')}`;

  return {
    namespace: 'node',
    nodeId,
    realPath,
  };
}

export function fileTarget(uri: UriLike): CodeFileOwner & { realPath: string } {
  if (uri.scheme === 'foxwarm' && uri.authority === AGENT_FILES_AUTHORITY) return { agentFiles: true, realPath: uri.path };
  return parseFoxwarmUri(uri);
}

export function buildFoxwarmNodeUriString(nodeId: string, realPath: string): string {
  if (!isCoreNodeId(nodeId)) {
    throw new Error('nodeId must be a valid Core Node ID.');
  }
  if (!realPath.startsWith('/')) {
    throw new Error('realPath must be absolute.');
  }

  const encodedNodeId = encodeURIComponent(nodeId);
  const encodedPath = realPath.split('/').map((segment, index) => index === 0 ? '' : encodeURIComponent(segment)).join('/');
  return `foxwarm://node+${encodedNodeId}${encodedPath}`;
}
