import { MAX_CORE_NODE_ID_LENGTH } from './nodeIdentity';

/** A delivered copy kept in an Agent's own file store (hosted mode), named by store path. */
export interface FileDeliveryStoreLocation {
  kind: 'agent';
  agent: string;
  path: string;
}

interface FileDeliveryFields {
  deliveryId: string;
  targetKind: 'session' | 'channel';
  targetId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sourceNodeId: string;
}

/** Version 1, and version 2 with a Main-owned physical path. */
export interface FileDeliveryPathArtifact extends FileDeliveryFields {
  version: 1 | 2;
  downloadPath: string;
  downloadNodeId: 'master';
  location?: undefined;
}

/** Version 2 with an Agent-store location instead of a physical path. */
export interface FileDeliveryStoreArtifact extends FileDeliveryFields {
  version: 2;
  location: FileDeliveryStoreLocation;
  downloadPath?: undefined;
  downloadNodeId?: undefined;
}

/**
 * Bounded, persisted receipt for one successful send_file delivery. Bytes never cross this DTO,
 * and it is never an access capability. Version 2 carries exactly one of a physical download
 * path or an Agent-store location.
 */
export type FileDeliveryArtifact = FileDeliveryPathArtifact | FileDeliveryStoreArtifact;

const absolutePath = /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/;
const agentName = /^[a-zA-Z0-9_-]+$/;

/** A relative '/'-separated store path: no empty, '.' or '..' segment, backslash or control character. */
function storePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value)
    && value.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
}

function storeLocation(value: unknown): FileDeliveryStoreLocation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.kind !== 'agent' || typeof v.agent !== 'string' || v.agent.length > 512 || !agentName.test(v.agent) || !storePath(v.path)) return undefined;
  return { kind: 'agent', agent: v.agent, path: v.path };
}

export function parseFileDeliveryArtifact(value: unknown): FileDeliveryArtifact | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const text = (key: string, max: number) => typeof v[key] === 'string' && (v[key] as string).length > 0 && (v[key] as string).length <= max && !(v[key] as string).includes('\0');
  if ((v.version !== 1 && v.version !== 2) || !text('deliveryId', 128) || !['session', 'channel'].includes(String(v.targetKind)) || !text('targetId', 512)
    || !text('fileName', 512) || /[\\/]/.test(v.fileName as string) || !text('mimeType', 128)
    || !text('sourceNodeId', MAX_CORE_NODE_ID_LENGTH)
    || !Number.isSafeInteger(v.sizeBytes) || (v.sizeBytes as number) < 0) return undefined;
  const fields: FileDeliveryFields = {
    deliveryId: v.deliveryId as string, targetKind: v.targetKind as FileDeliveryFields['targetKind'], targetId: v.targetId as string,
    fileName: v.fileName as string, mimeType: v.mimeType as string, sizeBytes: v.sizeBytes as number, sourceNodeId: v.sourceNodeId as string,
  };
  // Version 1 keeps its original reading: a physical path, other keys ignored. Version 2 has
  // exactly one of a physical path or a store location.
  if (v.version === 2 && v.location !== undefined) {
    const location = storeLocation(v.location);
    return location && v.downloadPath === undefined && v.downloadNodeId === undefined ? { version: 2, ...fields, location } : undefined;
  }
  if (!text('downloadPath', 4096) || !absolutePath.test(v.downloadPath as string) || v.downloadNodeId !== 'master') return undefined;
  return { version: v.version, ...fields, downloadPath: v.downloadPath as string, downloadNodeId: 'master' };
}
