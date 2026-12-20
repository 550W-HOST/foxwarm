import { sessionUrl } from '../../workSession';
import * as vscode from 'vscode';
import { codeWorkspaceDocumentName } from '../../../shared/src/codeWorkspace';
import { codeWorkspaceKey } from '../../../shared/src/codeFileTarget';
import { fileTarget } from './foxwarmUri';
import {
  normalizeConfigFilesResponse,
  normalizeWorkspaceRootsResponse,
  type FoxwarmConfigFile,
  type FoxwarmConfigFileKind,
  type FoxwarmWorkspaceRoot,
  type FoxwarmWorkspaceRootKind,
} from './workspaceRoots';

const API_PREFIX = '/api/vscode-web/fs';

function deriveApiBase(extensionUri: vscode.Uri): string {
  if (extensionUri.scheme !== 'http' && extensionUri.scheme !== 'https') {
    return API_PREFIX;
  }

  const marker = '/vscode-web/extensions/foxwarm-fs';
  const markerIndex = extensionUri.path.indexOf(marker);
  const prefix = markerIndex >= 0 ? extensionUri.path.slice(0, markerIndex) : '';
  return `${extensionUri.scheme}://${extensionUri.authority}${prefix}${API_PREFIX}`;
}

function queryString(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  return search.toString();
}

// An Explorer refresh and several editor opens can consume the hosted tenant's request burst.
// Retry only reads, after the owner's delay; sustained pressure still reaches the caller.
async function fetchRead(url: string): Promise<Response> {
  let remainingSeconds = 5;
  for (;;) {
    const response = await fetch(url, { credentials: 'include' });
    if (response.status !== 429) return response;
    const retryAfter = response.headers.get('Retry-After');
    if (!retryAfter || !/^\d+$/.test(retryAfter)) return response;
    const seconds = Number(retryAfter);
    if (seconds < 1 || seconds > remainingSeconds) return response;
    remainingSeconds -= seconds;
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  }
}

function mapFileSystemError(uri: vscode.Uri, status: number, code?: string, message?: string): vscode.FileSystemError {
  // Keep the VS Code error code, but do not replace an actionable backend cause
  // with only a resource URI (which is all an open-request alert can display).
  const detail = message ? `${message}\n\n${uri.toString()}` : uri;
  switch (code || status) {
    case 'FileNotFound':
    case 404:
      return vscode.FileSystemError.FileNotFound(detail);
    case 'FileExists':
    case 409:
      return vscode.FileSystemError.FileExists(detail);
    case 'FileNotADirectory':
      return vscode.FileSystemError.FileNotADirectory(detail);
    case 'FileIsADirectory':
      return vscode.FileSystemError.FileIsADirectory(detail);
    case 'NoPermissions':
    case 401:
    case 403:
      return vscode.FileSystemError.NoPermissions(detail);
    case 'Unavailable':
    case 503:
      return vscode.FileSystemError.Unavailable(detail);
    default:
      return new vscode.FileSystemError(message || `Foxwarm filesystem request failed (${status}).`);
  }
}

export class FoxwarmFileSystemProvider implements vscode.FileSystemProvider {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changeEmitter.event;

  constructor(private readonly apiBase: string) {}

  static fromExtensionContext(context: vscode.ExtensionContext): FoxwarmFileSystemProvider {
    return new FoxwarmFileSystemProvider(deriveApiBase(context.extensionUri));
  }

  watch(_uri: vscode.Uri, _options: { readonly recursive: boolean; readonly excludes: readonly string[] }): vscode.Disposable {
    // MVP: no backend watch channel yet. VS Code still functions with explicit
    // refreshes and events emitted for writes through this provider.
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.fetchJson(uri, 'stat');
  }

  // A persisted workspace without a master Node is stat, read and written, nothing else.
  private static refuseWorkspace(uri: vscode.Uri): void {
    if (codeWorkspaceDocumentName(uri)) throw vscode.FileSystemError.NoPermissions(uri);
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    FoxwarmFileSystemProvider.refuseWorkspace(uri);
    const payload = await this.fetchJson<{ entries: Array<{ name: string; type: vscode.FileType }> }>(uri, 'read-directory');
    return payload.entries.map((entry) => [entry.name, entry.type]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const response = await this.fetch(uri, 'read-file');
    return new Uint8Array(await response.arrayBuffer());
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { readonly create: boolean; readonly overwrite: boolean }): Promise<void> {
    await this.fetch(uri, 'write-file', {
      method: 'PUT',
      query: { create: options.create ? 1 : 0, overwrite: options.overwrite ? 1 : 0 },
      body: content,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    this.fireSoon({ type: vscode.FileChangeType.Changed, uri });
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    FoxwarmFileSystemProvider.refuseWorkspace(uri);
    await this.postJson(uri, 'create-directory', {});
    this.fireSoon({ type: vscode.FileChangeType.Created, uri });
  }

  async delete(uri: vscode.Uri, options: { readonly recursive: boolean }): Promise<void> {
    FoxwarmFileSystemProvider.refuseWorkspace(uri);
    await this.postJson(uri, 'delete', { recursive: options.recursive });
    this.fireSoon({ type: vscode.FileChangeType.Deleted, uri });
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { readonly overwrite: boolean }): Promise<void> {
    FoxwarmFileSystemProvider.refuseWorkspace(oldUri);
    FoxwarmFileSystemProvider.refuseWorkspace(newUri);
    const oldTarget = fileTarget(oldUri);
    const newTarget = fileTarget(newUri);
    if (codeWorkspaceKey(oldTarget) !== codeWorkspaceKey(newTarget)) {
      throw vscode.FileSystemError.NoPermissions(newUri);
    }

    const target = oldTarget.agentFiles ? { agentFiles: oldTarget.realPath } : { nodeId: oldTarget.nodeId };
    const response = await fetch(sessionUrl(`${this.apiBase}/rename?${queryString(target)}`), {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeId: oldTarget.nodeId,
        oldPath: oldTarget.realPath,
        newPath: newTarget.realPath,
        overwrite: options.overwrite,
      }),
    });
    await this.ensureOk(newUri, response);
    this.fireSoon(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    );
  }

  notifyExternalChange(uri: vscode.Uri): void {
    this.fireSoon({ type: vscode.FileChangeType.Changed, uri });
  }

  async getWorkspaceRoots(): Promise<Record<FoxwarmWorkspaceRootKind, FoxwarmWorkspaceRoot> | null> {
    return normalizeWorkspaceRootsResponse(await this.getWorkspaceMetadata());
  }

  async getConfigFiles(): Promise<Record<FoxwarmConfigFileKind, FoxwarmConfigFile> | null> {
    return normalizeConfigFilesResponse(await this.getWorkspaceMetadata());
  }

  private async getWorkspaceMetadata(): Promise<unknown> {
    const response = await fetchRead(`${this.apiBase}/workspace-roots`);
    if (!response.ok) {
      let message = `Foxwarm workspace root request failed (${response.status}).`;
      try {
        const payload = await response.json() as { error?: unknown };
        if (typeof payload.error === 'string' && payload.error) message = payload.error;
      } catch {
        // Keep the status-based error for non-JSON responses.
      }
      throw new Error(message);
    }
    return response.json();
  }

  private async fetchJson<T>(uri: vscode.Uri, operation: string): Promise<T> {
    const response = await this.fetch(uri, operation);
    return response.json() as Promise<T>;
  }

  private async postJson(uri: vscode.Uri, operation: string, body: Record<string, unknown>): Promise<void> {
    await this.fetch(uri, operation, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private async fetch(uri: vscode.Uri, operation: string, init?: RequestInit & { query?: Record<string, string | number | boolean | undefined> }): Promise<Response> {
    const workspace = codeWorkspaceDocumentName(uri);
    const location = workspace ? { codeWorkspace: workspace } : (() => {
      const target = fileTarget(uri);
      return target.agentFiles ? { agentFiles: target.realPath } : { nodeId: target.nodeId, path: target.realPath };
    })();
    const query = queryString({ ...location, ...init?.query });
    const url = sessionUrl(`${this.apiBase}/${operation}?${query}`);
    const response = init ? await fetch(url, { ...init, credentials: 'include' }) : await fetchRead(url);
    await this.ensureOk(uri, response);
    return response;
  }

  private async ensureOk(uri: vscode.Uri, response: Response): Promise<void> {
    if (response.ok) {
      return;
    }

    let payload: { code?: string; error?: string } = {};
    try {
      payload = await response.json();
    } catch {
      // ignore non-json error bodies
    }
    throw mapFileSystemError(uri, response.status, payload.code, payload.error);
  }

  private fireSoon(...events: vscode.FileChangeEvent[]): void {
    this.changeEmitter.fire(events);
  }
}
