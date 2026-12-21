#!/usr/bin/env node
/**
 * Node Client - Connect to foxwarm master and execute tools
 * Usage: cli-node-client --host http://master:3001/ --id my-node --token <pairing-token>
 */

import crypto from 'crypto';
import fs from 'fs-extra';
import http from 'http';
import path from 'path';
import { setNodeProcessTitle } from './processTitle';
import WebSocket from 'ws';
import { initializeNodeToolExecRecovery, nodeTools, setNodeToolSessionEventDispatcher, type NodeSessionEventMetadata } from '../../shared/dist/nodeTools';
import { expandHomePath } from '../../shared/dist/execCwd';
import { withResolvedPathSidecar, type ResolvedToolPath } from '../../shared/dist/resolvedPathMetadata';
import { rejectUnsupportedAgentPathVariable } from '../../shared/dist/agentPathVariables';
import { PersistentExecManager } from '../../shared/dist/persistentExec';
import { nativeFileOperations } from '../../shared/dist/fileOperations';
import { CLI_NODE_CAPABILITIES } from '../../shared/dist/nodeCapabilities';
import {
  CURRENT_NODE_PROTOCOL_RANGE,
  negotiateNodeProtocol,
  resolveAdvertisedNodeProtocol,
  type ExternalNodeOwner,
} from '../../shared/dist/nodeProtocol';
import { readNodeTransferFile, writeNodeTransferFile } from '../../shared/dist/nodeFileTransfer';
import { streamReadFile, streamWriteFile } from './fileStream';
import { executeVscodeNodeService, serializeVscodeNodeServiceError, VSCODE_NODE_SERVICE_VERSIONS, type VscodeNodeServiceName } from '../../shared/dist/vscodeNodeService';
import { createMasterWebSocketOptions, getMasterProxyInfo } from './masterProxy';
import { loadNodePtyService, type NodePtyService, type NodePtyServiceEvent } from './nodePtyService';

type LogPayload = Record<string, any> | Error | any;
const logger = {
  info: (payload?: LogPayload, message?: string) => logLine('info', payload, message),
  warn: (payload?: LogPayload, message?: string) => logLine('warn', payload, message),
  error: (payload?: LogPayload, message?: string) => logLine('error', payload, message),
};
function logLine(level: string, payload?: LogPayload, message?: string) {
  if (process.env.FOXWARM_NO_CONSOLE_LOG === '1') return;
  if (typeof payload === 'string' && message === undefined) {
    console.error(`[${level}] ${payload}`);
  } else {
    console.error(`[${level}] ${message || ''}`, payload || '');
  }
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

export interface CliNodeSessionSummary {
  id: string;
  displayName?: string;
  messageCount: number;
  lastMessageTime: number | null;
  currentNode?: string;
  cwd?: string;
  busy?: boolean;
  queueLength?: number;
}

export interface CliNodeHistoryMessage {
  index: number;
  role: string;
  text: string;
  timestamp?: number;
}

export interface NodeClientOptions {
  host: string;
  nodeId?: string;
  token?: string;
  authToken?: string;
  credentialsFile?: string;
  localTrigger?: boolean;
  localTriggerPort?: number;
  /** Optional hook called before each tool execution. Return false/'rejected'/'timeout' to reject. */
  toolCallInterceptor?: (tool: string, args: any, sessionId: string, callId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<boolean | string>;
  /** Optional status callback for UI integration */
  onStatus?: (event: string, detail?: Record<string, any>) => void;
}

type StoredNodeCredentials = {
  nodeId: string;
  authToken: string;
  pairedAt: number;
}

const DEFAULT_LOCAL_TRIGGER_HOST = '127.0.0.1';


const NODE_CLIENT_HEARTBEAT_INTERVAL_MS = 30_000;
const NODE_CLIENT_HEARTBEAT_TIMEOUT_MS = 10_000;

type LocalTriggerRuntime = {
  host: string;
  port: number;
  token: string;
  tokenFile: string;
  metaFile: string;
  scriptFile: string;
};

function resolveNodeStateDir(credentialsFile?: string): string {
  return credentialsFile
    ? path.dirname(path.resolve(credentialsFile))
    : path.resolve(process.cwd(), 'state');
}

function buildLocalTriggerPaths(stateDir: string) {
  return {
    tokenFile: path.join(stateDir, 'node_local_trigger_token'),
    metaFile: path.join(stateDir, 'node_local_trigger.json'),
    scriptFile: path.join(stateDir, 'trigger-session-event.sh'),
  };
}

function buildLocalTriggerScript(metaFile: string, tokenFile: string): string {
  return `#!/bin/sh
set -eu
META_FILE="${metaFile}"
TOKEN_FILE="${tokenFile}"
if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <session-id> <message> [event-type]" >&2
  exit 1
fi
SESSION_ID="$1"
MESSAGE="$2"
EVENT_TYPE="\${3:-trigger}"
python3 - "$META_FILE" "$TOKEN_FILE" "$SESSION_ID" "$MESSAGE" "$EVENT_TYPE" <<'PY'
import json, sys, urllib.request
meta_path, token_path, session_id, message, event_type = sys.argv[1:]
with open(meta_path, 'r', encoding='utf-8') as f:
    meta = json.load(f)
with open(token_path, 'r', encoding='utf-8') as f:
    token = f.read().strip()
req = urllib.request.Request(
    f"http://{meta['host']}:{meta['port']}/trigger" ,
    data=json.dumps({
        'sessionId': session_id,
        'message': message,
        'eventType': event_type,
    }).encode('utf-8'),
    headers={
        'Content-Type': 'application/json',
        'Authorization': f'Bearer {token}',
    },
    method='POST',
)
with urllib.request.urlopen(req) as resp:
    sys.stdout.write(resp.read().decode('utf-8'))
PY
`;
}

export class NodeClient {
  private ws: WebSocket | null = null;
  private host: string;
  private requestedName: string;
  private pairingToken?: string;
  private credentialsFile?: string;
  private initialAuthCredentialsPending = false;
  private connectedNodeId: string | null = null;
  private authToken?: string;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 5000; // 5 seconds
  private forceImmediateReconnect = false;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private heartbeatAwaitingPong = false;
  private heartbeatLastPingAt = 0;
  private pairingRejected = false;
  private protocolIncompatible = false;
  private explicitlyDisconnected = false;
  private negotiatedNodeProtocol = 0;
  private readonly externalDefaultCwd = process.cwd();
  private readonly externalExecRuntimes = new Map<string, {
    manager: PersistentExecManager;
    completed: Map<string, { output: string; cwd: string }>;
    released: boolean;
    root: string;
    inflight: number;
    uncertainRunning: boolean;
  }>();
  private readonly releasedExternalOwners = new Map<string, NodeJS.Timeout>();
  private localTriggerEnabled = true;
  private localTriggerPort = 0;
  private localTriggerServer: http.Server | null = null;
  private localTriggerRuntime: LocalTriggerRuntime | null = null;
  private toolCallInterceptor?: (tool: string, args: any, sessionId: string, callId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<boolean | string>;
  private onStatus?: (event: string, detail?: Record<string, any>) => void;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private nodePtyService?: NodePtyService;
  private execRecoveryStarted = false;

  constructor(options: NodeClientOptions) {
    this.host = options.host;
    this.requestedName = options.nodeId || `node_${Date.now()}`;
    this.pairingToken = options.token;
    this.credentialsFile = options.credentialsFile;
    this.connectedNodeId = options.authToken && options.nodeId ? options.nodeId : null;
    this.authToken = options.authToken;
    this.initialAuthCredentialsPending = !!(options.authToken && options.nodeId);
    this.localTriggerEnabled = options.localTrigger !== false;
    this.localTriggerPort = typeof options.localTriggerPort === 'number' && Number.isFinite(options.localTriggerPort)
      ? options.localTriggerPort
      : 0;
    this.toolCallInterceptor = options.toolCallInterceptor;
    this.onStatus = options.onStatus;
    setNodeToolSessionEventDispatcher((sessionId, message, eventType, metadata) => (
      this.sendSessionEvent(sessionId, message, eventType, metadata)
    ));
    const ptyLoad = loadNodePtyService({
      stateDir: resolveNodeStateDir(this.credentialsFile),
      emitEvent: (event) => this.sendNodePtyEvent(event),
    });
    this.nodePtyService = ptyLoad.service;
    if (ptyLoad.service) logger.info({ runtimeDir: ptyLoad.runtimeDir }, 'Remote PTY service available');
    else logger.warn({ runtimeDir: ptyLoad.runtimeDir, err: ptyLoad.error }, 'Remote PTY service unavailable; continuing without vscode-pty capability');
  }

  private getNodeCapabilities() {
    return {
      ...CLI_NODE_CAPABILITIES,
      features: { fileStream: 1, unifiedEdit: true, execWaitCancellation: true, remoteExecBackgroundRegistration: true, programmaticToolData: true, ...(!this.toolCallInterceptor ? { externalToolOwner: 1 } : {}) },
      services: {
        ...CLI_NODE_CAPABILITIES.services,
        ...(this.nodePtyService ? { 'vscode-pty': 1 } : {}),
      },
    };
  }

  private sendNodePtyEvent(event: NodePtyServiceEvent): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: 'node_service_event', service: 'vscode-pty', event }));
  }

  private get isAuthenticatedMode(): boolean {
    return !!(this.connectedNodeId && this.authToken);
  }

  private async loadStoredCredentials(): Promise<void> {
    // An explicitly supplied initial credential must not be silently replaced
    // by an older credentials file.
    if (this.initialAuthCredentialsPending) return;
    if (!this.credentialsFile || !await fs.pathExists(this.credentialsFile)) {
      return;
    }

    const stored = await fs.readJSON(this.credentialsFile) as StoredNodeCredentials;
    if (stored?.nodeId && stored?.authToken) {
      this.connectedNodeId = stored.nodeId;
      this.authToken = stored.authToken;
    }
  }

  private async saveStoredCredentials(nodeId: string, authToken: string): Promise<void> {
    if (!this.credentialsFile) {
      return;
    }

    await fs.ensureDir(path.dirname(this.credentialsFile));
    await fs.writeJSON(this.credentialsFile, {
      nodeId,
      authToken,
      pairedAt: Date.now(),
    }, { spaces: 2, mode: 0o600 });
    await fs.chmod(this.credentialsFile, 0o600);
  }

  private async clearStoredCredentials(): Promise<void> {
    this.connectedNodeId = null;
    this.authToken = undefined;
    if (this.credentialsFile && await fs.pathExists(this.credentialsFile)) {
      await fs.remove(this.credentialsFile);
    }
  }

  private async ensureLocalTriggerRuntime(): Promise<LocalTriggerRuntime> {
    if (this.localTriggerRuntime) {
      return this.localTriggerRuntime;
    }

    const stateDir = resolveNodeStateDir(this.credentialsFile);
    const { tokenFile, metaFile, scriptFile } = buildLocalTriggerPaths(stateDir);
    await fs.ensureDir(stateDir);

    let token: string;
    if (await fs.pathExists(tokenFile)) {
      token = String(await fs.readFile(tokenFile, 'utf8')).trim();
    } else {
      token = crypto.randomBytes(32).toString('hex');
      await fs.writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
    }

    this.localTriggerRuntime = {
      host: DEFAULT_LOCAL_TRIGGER_HOST,
      port: this.localTriggerPort,
      token,
      tokenFile,
      metaFile,
      scriptFile,
    };
    return this.localTriggerRuntime;
  }

  private async writeLocalTriggerArtifacts(runtime: LocalTriggerRuntime): Promise<void> {
    await fs.writeJson(runtime.metaFile, {
      host: runtime.host,
      port: runtime.port,
      tokenFile: runtime.tokenFile,
      scriptFile: runtime.scriptFile,
      nodeId: this.connectedNodeId,
    }, { spaces: 2 });
    await fs.writeFile(runtime.scriptFile, buildLocalTriggerScript(runtime.metaFile, runtime.tokenFile), { mode: 0o700 });
  }

  async startLocalTriggerServer(): Promise<void> {
    if (!this.localTriggerEnabled || this.localTriggerServer) {
      return;
    }

    const runtime = await this.ensureLocalTriggerRuntime();
    this.localTriggerServer = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        if (url.pathname !== '/trigger') {
          res.statusCode = 404;
          res.end('Not found');
          return;
        }
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end('Method not allowed');
          return;
        }

        const authHeader = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
        const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
        const headerToken = Array.isArray(req.headers['x-node-trigger-token']) ? req.headers['x-node-trigger-token'][0] : req.headers['x-node-trigger-token'];
        const providedToken = bearer || headerToken;
        if (providedToken !== runtime.token) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : '';
        const message = typeof body.message === 'string' && body.message.trim() ? body.message : '';
        const eventType = body.eventType === 'background' || body.eventType === 'onboot' ? body.eventType : 'trigger';

        if (!sessionId || !message) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'sessionId and message are required' }));
          return;
        }

        await this.sendSessionEvent(sessionId, message, eventType);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        logger.warn({ err }, 'Local node trigger request failed');
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.localTriggerServer!.once('error', reject);
      this.localTriggerServer!.listen(runtime.port, runtime.host, () => resolve());
    });
    const address = this.localTriggerServer.address();
    if (address && typeof address === 'object') {
      runtime.port = address.port;
    }
    await this.writeLocalTriggerArtifacts(runtime);
    logger.info({ host: runtime.host, port: runtime.port, tokenFile: runtime.tokenFile, scriptFile: runtime.scriptFile }, 'Node local trigger endpoint ready');
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    this.heartbeatAwaitingPong = false;
    this.heartbeatLastPingAt = 0;
  }

  private markHeartbeatAlive(): void {
    this.heartbeatAwaitingPong = false;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.heartbeatAwaitingPong && Date.now() - this.heartbeatLastPingAt >= NODE_CLIENT_HEARTBEAT_TIMEOUT_MS) {
        logger.warn({ nodeId: this.connectedNodeId || this.requestedName }, 'Master heartbeat timed out; terminating stale node client socket');
        try {
          this.ws.terminate();
        } catch (err) {
          logger.warn({ err, nodeId: this.connectedNodeId || this.requestedName }, 'Failed to terminate stale node client socket');
        }
        return;
      }
      try {
        this.heartbeatAwaitingPong = true;
        this.heartbeatLastPingAt = Date.now();
        this.ws.ping();
      } catch (err) {
        logger.warn({ err, nodeId: this.connectedNodeId || this.requestedName }, 'Failed to send node client heartbeat ping');
      }
    }, NODE_CLIENT_HEARTBEAT_INTERVAL_MS);
    this.heartbeatInterval.unref?.();
  }

  private async stopLocalTriggerServer(): Promise<void> {
    if (!this.localTriggerServer) {
      return;
    }
    const server = this.localTriggerServer;
    this.localTriggerServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async connect(): Promise<void> {
    this.explicitlyDisconnected = false;
    await this.loadStoredCredentials();

    if (!this.isAuthenticatedMode && !this.pairingToken) {
      throw new Error('Node client needs either stored/auth credentials or a pairing token');
    }

    const wsUrl = this.isAuthenticatedMode
      ? this.host.replace(/^http/, 'ws') + `/node_ws?id=${encodeURIComponent(String(this.connectedNodeId))}&auth=${encodeURIComponent(String(this.authToken))}`
      : this.host.replace(/^http/, 'ws') + `/node_ws?token=${encodeURIComponent(String(this.pairingToken))}`;

    const proxyInfo = getMasterProxyInfo(wsUrl);
    logger.info({
      host: this.host,
      nodeId: this.connectedNodeId,
      requestedName: this.requestedName,
      mode: this.isAuthenticatedMode ? 'authenticated' : 'pairing',
      proxy: proxyInfo?.sanitizedProxyUrl,
    }, 'Connecting to foxwarm master...');
    this.onStatus?.('connecting', { mode: this.isAuthenticatedMode ? 'authenticated' : 'pairing' });

    this.ws = new WebSocket(wsUrl, createMasterWebSocketOptions(wsUrl));

    this.ws.on('open', () => {
      logger.info({ nodeId: this.connectedNodeId, mode: this.isAuthenticatedMode ? 'authenticated' : 'pairing' }, 'Connected to foxwarm master');
      this.onStatus?.('connected', { mode: this.isAuthenticatedMode ? 'authenticated' : 'pairing' });

      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.startHeartbeat();

      if (this.isAuthenticatedMode) {
        this.send({
          type: 'node_register',
          launchInfo: this.launchInfo(),
          nodeType: 'cli-node',
          capabilities: this.getNodeCapabilities(),
          nodeProtocol: CURRENT_NODE_PROTOCOL_RANGE,
        });
      } else {
        this.send({
          type: 'pair_request',
          requestedName: this.requestedName,
          nodeType: 'cli-node',
          capabilities: this.getNodeCapabilities(),
          nodeProtocol: CURRENT_NODE_PROTOCOL_RANGE,
        });
      }
    });

    this.ws.on('message', async (data: Buffer) => {
      this.markHeartbeatAlive();
      try {
        const message = JSON.parse(data.toString());
        await this.handleMessage(message);
      } catch (e) {
        logger.error({ err: e }, 'Error handling message from master');
      }
    });

    this.ws.on('pong', () => {
      this.markHeartbeatAlive();
    });

    this.ws.on('close', async (code: number, reason: Buffer) => {
      for (const controller of this.fileStreams) controller.abort();
      this.stopHeartbeat();
      const reasonText = reason.toString();
      this.rejectPendingRequests(new Error(`Remote node connection closed before master acknowledged the request (${code}${reasonText ? `: ${reasonText}` : ''})`));
      logger.warn({ code, reason: reasonText }, 'Disconnected from master');
      this.onStatus?.('disconnected', { code, reason: reasonText });
      if (this.explicitlyDisconnected) return;
      if (this.pairingRejected) {
        logger.warn('Pairing was rejected; not reconnecting automatically');
        return;
      }
      if (this.protocolIncompatible) {
        logger.error('Node protocol is incompatible; automatic reconnect is disabled until the Node client is updated and restarted');
        return;
      }
      if (code === 1008 && reasonText.includes('Invalid node credentials') && this.pairingToken) {
        logger.warn('Clearing stored node credentials after auth failure; falling back to pairing token');
        await this.clearStoredCredentials();
      }
      this.scheduleReconnect();
    });

    this.ws.on('error', (err: Error) => {
      this.stopHeartbeat();
      logger.error({ err }, 'WebSocket error');
    });
  }

  private scheduleReconnect(): void {
    if (this.explicitlyDisconnected || this.reconnectTimer) {
      return;
    }

    const delay = this.forceImmediateReconnect ? 250 : this.reconnectDelay;
    this.forceImmediateReconnect = false;
    logger.info({ delay }, 'Scheduling reconnect...');
    this.onStatus?.('reconnecting', { delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(err => {
        logger.error({ err }, 'Reconnect failed');
        this.scheduleReconnect();
      });
    }, delay);
  }

  private async handleMessage(message: any): Promise<void> {
    switch (message.type) {
      case 'registered':
        let negotiated = 0;
        try {
          const advertisedMaster = resolveAdvertisedNodeProtocol(message.nodeProtocol?.master);
          const compatibility = negotiateNodeProtocol(CURRENT_NODE_PROTOCOL_RANGE, advertisedMaster.range);
          const selectedProtocol = message.nodeProtocol === undefined && advertisedMaster.legacy
            ? compatibility.negotiated
            : message.nodeProtocol?.negotiated;
          if (compatibility.status !== 'compatible' || selectedProtocol !== compatibility.negotiated) {
            this.protocolIncompatible = true;
            const masterLabel = advertisedMaster.legacy
              ? `legacy/${advertisedMaster.range.min}`
              : `${advertisedMaster.range.min}-${advertisedMaster.range.max}`;
            const protocolMessage = compatibility.status === 'compatible'
              ? `Master returned invalid Node protocol selection ${String(message.nodeProtocol?.negotiated)}; expected ${compatibility.negotiated}. Update the Foxwarm Master or use a compatible Node client.`
              : `Master Node protocol incompatible: client supports ${CURRENT_NODE_PROTOCOL_RANGE.min}-${CURRENT_NODE_PROTOCOL_RANGE.max}, Master supports ${masterLabel}. Update the Foxwarm Master or use a compatible Node client.`;
            logger.error({ compatibility }, protocolMessage);
            this.onStatus?.('protocol_incompatible', { compatibility, message: protocolMessage });
            this.ws?.close(1008, protocolMessage.slice(0, 120));
            return;
          }
          negotiated = selectedProtocol;
        } catch (error) {
          this.protocolIncompatible = true;
          logger.error({ err: error }, 'Master returned an invalid Node protocol negotiation result');
          this.ws?.close(1008, 'Invalid Node protocol negotiation result');
          return;
        }
        this.protocolIncompatible = false;
        this.negotiatedNodeProtocol = negotiated;
        if (this.initialAuthCredentialsPending && this.authToken && this.connectedNodeId === message.nodeId) {
          await this.saveStoredCredentials(String(message.nodeId), this.authToken);
          this.initialAuthCredentialsPending = false;
        }
        logger.info({ nodeId: message.nodeId }, 'Node registered');
        this.onStatus?.('registered', { nodeId: message.nodeId });
        this.connectedNodeId = message.nodeId;
        if (!this.execRecoveryStarted) {
          this.execRecoveryStarted = true;
          void initializeNodeToolExecRecovery().catch(error => {
            logger.error({ err: error }, 'Failed to initialize persistent exec recovery');
          });
        }
        if (this.localTriggerRuntime) {
          await this.writeLocalTriggerArtifacts(this.localTriggerRuntime);
        }
        break;
      case 'node_incompatible':
        this.protocolIncompatible = true;
        logger.error({
          code: message.code,
          nodeId: message.nodeId,
          clientProtocol: message.clientProtocol,
          masterProtocol: message.masterProtocol,
        }, message.message || 'Node protocol is incompatible; update and restart this Node client');
        this.onStatus?.('protocol_incompatible', message);
        break;
      case 'pair_pending':
        logger.info({ pendingId: message.pendingId, requestedName: message.requestedName }, `Node pairing pending approval. Run /node approve ${String(message.pendingId)}`);
        this.onStatus?.('pair_pending', { pendingId: message.pendingId, approvalCommand: `/node approve ${String(message.pendingId)}` });
        break;
      case 'pair_approved':
        logger.info({ nodeId: message.nodeId }, 'Node pairing approved, storing credentials');
        this.onStatus?.('pair_approved', { nodeId: message.nodeId });
        await this.saveStoredCredentials(String(message.nodeId), String(message.authToken));
        this.connectedNodeId = String(message.nodeId);
        this.authToken = String(message.authToken);
        if (this.localTriggerRuntime) {
          await this.writeLocalTriggerArtifacts(this.localTriggerRuntime);
        }
        this.forceImmediateReconnect = true;
        this.ws?.close(1000, 'Reconnect with node credentials');
        break;
      case 'pair_rejected':
        logger.warn({ pendingId: message.pendingId, reason: message.reason }, 'Node pairing rejected');
        this.pairingRejected = true;
        break;
      case 'tool_call_cancel':
        this.foregroundExecCalls.get(message.callId)?.abort();
        break;
      case 'tool_call':
        await this.handleToolCall(message);
        break;
      case 'external_exec_result_request':
        await this.handleExternalExecResultRequest(message);
        break;
      case 'external_exec_release':
        this.handleExternalExecRelease(message.owner);
        break;
      case 'file_stream_read_request':
      case 'file_stream_write_request':
        await this.handleFileStreamRequest(message);
        break;
      case 'file_read_request':
        await this.handleFileReadRequest(message);
        break;
      case 'file_write_request':
        await this.handleFileWriteRequest(message);
        break;
      case 'node_service_request':
        await this.handleNodeServiceRequest(message);
        break;
      case 'node_service_command':
        await this.handleNodeServiceCommand(message);
        break;
      case 'cli_response':
        this.handleCliResponse(message);
        break;
      case 'session_event_accepted':
        this.handleCliResponse({ type: 'cli_response', requestId: message.requestId, ok: true, result: { accepted: true } });
        break;
      case 'error':
        if (message.requestId) this.handleCliResponse({ type: 'cli_response', requestId: message.requestId, ok: false, error: message.error || 'Unknown error' });
        else logger.warn({ error: message.error }, 'Error from master');
        break;
      default:
        logger.warn({ type: message.type }, 'Unknown message type from master');
    }
  }

  private readonly fileStreams = new Set<AbortController>();

  private async handleFileStreamRequest(message: any): Promise<void> {
    const transferId = String(message.transferId || '');
    const socket = this.ws;
    const controller = new AbortController();
    this.fileStreams.add(controller);
    try {
      if (!this.connectedNodeId || !this.authToken) throw new Error('Node is not authenticated.');
      const connection = { host: this.host, nodeId: this.connectedNodeId, authToken: this.authToken, signal: controller.signal };
      const input = {
        transferId,
        filePath: String(message.filePath || ''),
        agentName: typeof message.agentName === 'string' && message.agentName.trim() ? message.agentName : 'main',
        restrictToAgentDir: message.restrictToAgentDir === true,
        sessionCwd: typeof message.sessionCwd === 'string' ? message.sessionCwd : undefined,
      };
      if (message.type === 'file_stream_read_request') {
        const file = await streamReadFile(connection, input);
        if (file && this.ws === socket) this.send({ type: 'file_read_response', transferId, file });
      } else {
        const result = await streamWriteFile(connection, { ...input, overwrite: message.overwrite === true, sizeBytes: message.sizeBytes });
        if (this.ws === socket) this.send({ type: 'file_write_response', transferId, result });
      }
    } catch (error: any) {
      if (this.ws === socket && !controller.signal.aborted) this.send({ type: 'file_transfer_error', transferId, error: error.message || String(error) });
    } finally {
      this.fileStreams.delete(controller);
    }
  }

  private async handleFileReadRequest(message: any): Promise<void> {
    const transferId = String(message.transferId || '');
    const filePath = String(message.filePath || '');
    const agentName = typeof message.agentName === 'string' && message.agentName.trim().length > 0
      ? message.agentName
      : 'main';

    try {
      const file = await readNodeTransferFile(filePath, agentName, message.restrictToAgentDir === true, typeof message.sessionCwd === 'string' ? message.sessionCwd : undefined);
      this.send({
        type: 'file_read_response',
        transferId,
        file,
      });
    } catch (e: any) {
      this.send({
        type: 'file_transfer_error',
        transferId,
        error: e.message || String(e),
      });
    }
  }

  private async handleNodeServiceRequest(message: any): Promise<void> {
    const requestId = String(message.requestId || '');
    const service = String(message.service || '');
    const operation = String(message.operation || '');
    try {
      const result = await this.executeNodeService(service, operation, message.args);
      this.send({ type: 'node_service_response', requestId, result });
    } catch (error) {
      this.send({ type: 'node_service_error', requestId, error: serializeVscodeNodeServiceError(error) });
    }
  }

  private async handleNodeServiceCommand(message: any): Promise<void> {
    const service = String(message.service || '');
    const operation = String(message.operation || '');
    try {
      await this.executeNodeService(service, operation, message.args);
    } catch (error) {
      this.send({
        type: 'node_service_event',
        service,
        event: {
          type: 'error',
          operation,
          ...(typeof message.args?.terminalId === 'string' ? { terminalId: message.args.terminalId } : {}),
          error: serializeVscodeNodeServiceError(error),
        },
      });
    }
  }

  private async executeNodeService(service: string, operation: string, args: any): Promise<any> {
    const serviceArgs = args && typeof args === 'object' ? args : {};
    if (service === 'vscode-pty') {
      if (!this.nodePtyService) throw new Error('vscode-pty service is unavailable on this node.');
      return this.nodePtyService.execute(operation, serviceArgs);
    }
    if (!(service in VSCODE_NODE_SERVICE_VERSIONS)) throw new Error(`Unsupported node service: ${service}`);
    return executeVscodeNodeService(service as VscodeNodeServiceName, operation, serviceArgs);
  }

  private async handleFileWriteRequest(message: any): Promise<void> {
    const transferId = String(message.transferId || '');
    const filePath = String(message.filePath || '');
    const agentName = typeof message.agentName === 'string' && message.agentName.trim().length > 0
      ? message.agentName
      : 'main';

    try {
      const result = await writeNodeTransferFile(filePath, agentName, String(message.dataBase64 || ''), message.overwrite === true, message.restrictToAgentDir === true, typeof message.sessionCwd === 'string' ? message.sessionCwd : undefined);
      this.send({
        type: 'file_write_response',
        transferId,
        result,
      });
    } catch (e: any) {
      this.send({
        type: 'file_transfer_error',
        transferId,
        error: e.message || String(e),
      });
    }
  }

  private readonly foregroundExecCalls = new Map<string, AbortController>();

  private async handleToolCall(message: any): Promise<void> {
    if (Object.prototype.hasOwnProperty.call(message, 'owner')) {
      await this.handleExternalToolCall(message);
      return;
    }
    const { callId, tool, args } = message;
    const timeoutMs = typeof message.timeoutMs === 'number' ? message.timeoutMs : undefined;
    const sessionId = typeof message.sessionId === 'string'
      ? message.sessionId
      : (typeof args?.sessionId === 'string' ? args.sessionId : 'node');
    const agentName = typeof message.agentName === 'string' && message.agentName.trim().length > 0
      ? message.agentName
      : 'main';
    let execStarted = false;
    const controller = tool === 'exec' ? new AbortController() : undefined;
    if (controller) this.foregroundExecCalls.set(callId, controller);
    logger.info({ callId, tool }, 'Executing tool');
    try {
      // Interceptor hook: allow external code to approve/reject before execution
      if (this.toolCallInterceptor) {
        const approval = this.toolCallInterceptor(tool, args, sessionId, callId, timeoutMs, controller?.signal);
        let stopWaiting: (() => void) | undefined;
        let result: boolean | string;
        try {
          if (controller) {
            const cancelled = new Promise<never>((_resolve, reject) => {
              stopWaiting = () => reject(new Error('Exec was not started because Stop or Run queued cancelled it; the command was not executed.'));
              controller.signal.addEventListener('abort', stopWaiting, { once: true });
              if (controller.signal.aborted) stopWaiting();
            });
            result = await Promise.race([approval, cancelled]);
          } else {
            result = await approval;
          }
        } finally {
          if (stopWaiting) controller?.signal.removeEventListener('abort', stopWaiting);
        }
        if (controller?.signal.aborted) throw new Error('Exec was not started because Stop or Run queued cancelled it; the command was not executed.');
        if (result !== true) {
          const reason = typeof result === 'string' ? result : 'rejected';
          const errorMsg = reason === 'timeout'
            ? 'Tool call timed out waiting for user confirmation on interactive node. The user was not present to approve.'
            : 'Tool execution rejected by user on interactive node';
          this.send({
            type: 'tool_call_error',
            callId,
            error: errorMsg,
            execStarted: false,
          });
          return;
        }
      }

      const toolFn = (nodeTools as any)[tool];
      if (!toolFn) {
        throw new Error(`Tool \`${tool}\` not found`);
      }

      const resolvedPaths: ResolvedToolPath[] = [];
      const ctx = {
        sessionId,
        ...(message.programmatic === true ? { programmatic: true as const } : {}),
        session: {
          id: sessionId,
          agent: agentName,
          currentNode: this.connectedNodeId || this.requestedName,
          cwd: typeof message.sessionCwd === 'string' ? message.sessionCwd : undefined,
        },
        runtimeNodeId: this.connectedNodeId || this.requestedName,
        signal: controller?.signal,
        backgroundExecId: typeof message.backgroundExecId === 'string' ? message.backgroundExecId : undefined,
        completionCapability: typeof message.completionCapability === 'string' ? message.completionCapability : undefined,
        onExecStarted: () => { execStarted = true; },
        registerBackgroundExec: async (metadata: { execId: string; completionCapability: string }) => {
          this.send({
            type: 'remote_exec_background',
            sessionId,
            execId: metadata.execId,
            completionCapability: metadata.completionCapability,
          });
        },
        fileOperations: nativeFileOperations,
        onResolvedPaths: (paths: ResolvedToolPath[]) => { resolvedPaths.push(...paths); },
        broadcast: async (text: string) => {
          this.send({
            type: 'broadcast',
            callId,
            text
          });
        },
        queueSystemEvent: async (text: string, eventType: 'background' | 'trigger' | 'onboot' = 'background', metadata?: NodeSessionEventMetadata) => {
          await this.sendSessionEvent(sessionId, text, eventType, metadata);
        }
      };

      const rawResult = await toolFn(args, ctx);
      const result = withResolvedPathSidecar(this.normalizeToolResult(rawResult), resolvedPaths);

      this.send({
        type: 'tool_call_response',
        callId,
        result
      });

      logger.info({ callId, tool }, 'Tool executed successfully');
    } catch (e: any) {
      logger.error({ err: e, callId, tool }, 'Tool execution failed');

      this.send({
        type: 'tool_call_error',
        callId,
        error: {
          message: e.message || String(e),
          ...(typeof e.code === 'string' ? { code: e.code } : {}),
        },
        ...(tool === 'exec' ? { execStarted } : {}),
      });
    } finally {
      if (controller) this.foregroundExecCalls.delete(callId);
    }
  }

  private async handleExternalToolCall(message: any): Promise<void> {
    const callId = message.callId;
    let execStarted = false;
    let runtimeForCall: Awaited<ReturnType<NodeClient['getExternalExecRuntime']>> | undefined;
    try {
      const owner: ExternalNodeOwner = message.owner;
      if (this.negotiatedNodeProtocol !== 3 || !owner || owner.kind !== 'external'
        || typeof owner.externalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(owner.externalId)
        || typeof owner.contextId !== 'string' || !/^[a-f0-9-]{36}$/i.test(owner.contextId)
        || Object.keys(owner).some(key => !['kind', 'externalId', 'contextId'].includes(key))
        || Object.prototype.hasOwnProperty.call(message, 'sessionId')
        || Object.prototype.hasOwnProperty.call(message, 'agentName')) {
        throw new Error('External Node owner is unsupported or invalid.');
      }
      const tool = message.tool;
      if (!['read', 'write', 'edit', 'apply_patch', 'exec', 'get_default_cwd'].includes(tool) || this.toolCallInterceptor) {
        throw new Error('This external Node tool is not available.');
      }
      const toolFn = (nodeTools as any)[tool];
      const cwd = typeof message.sessionCwd === 'string' && message.sessionCwd ? message.sessionCwd : this.externalDefaultCwd;
      let background = false;
      let execCwd: string | undefined;
      const ctx: Record<string, any> = {
        runtimeNodeId: this.connectedNodeId || this.requestedName,
        fileOperations: nativeFileOperations,
        resolveFilePath: (filePath: string) => {
          rejectUnsupportedAgentPathVariable(filePath);
          const expanded = expandHomePath(filePath);
          return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
        },
      };
      if (tool === 'exec') {
        if (typeof message.backgroundExecId !== 'string' || !/^[a-z]+-[a-z]+$/.test(message.backgroundExecId)
          || typeof message.completionCapability !== 'string' || !message.completionCapability) {
          throw new Error('External exec requires a reserved execution ID and signed completion capability.');
        }
        const runtime = await this.getExternalExecRuntime(owner);
        if (runtime.released) throw new Error('External execution context has expired.');
        runtime.inflight++;
        runtimeForCall = runtime;
        ctx.externalOwner = owner;
        ctx.externalExecManager = runtime.manager;
        ctx.externalCwd = cwd;
        ctx.backgroundExecId = message.backgroundExecId;
        ctx.completionCapability = message.completionCapability;
        ctx.onExecStarted = () => { execStarted = true; };
        ctx.registerBackgroundExec = async ({ execId, completionCapability }: { execId: string; completionCapability: string }) => {
          this.send({ type: 'external_exec_background', owner, execId, completionCapability });
        };
        ctx.onExecBackground = () => { background = true; };
        ctx.onExecForeground = (execId: string, output: string, cwd: string) => {
          execCwd = cwd;
          runtime.completed.set(execId, { output, cwd });
          if (runtime.completed.size > 20) runtime.completed.delete(runtime.completed.keys().next().value!);
        };
      }
      const result = this.normalizeToolResult(await toolFn(message.args, ctx));
      this.send({ type: 'tool_call_response', callId, result: tool === 'exec'
        ? { ...result, execId: message.backgroundExecId, background, ...(execCwd ? { cwd: execCwd } : {}) } : result });
    } catch (error: any) {
      this.send({ type: 'tool_call_error', callId, error: { message: error instanceof Error ? error.message : 'External Node tool failed.',
        ...(typeof error?.code === 'string' ? { code: error.code } : {}) }, ...(message.tool === 'exec' ? { execStarted } : {}) });
    } finally {
      if (runtimeForCall) {
        runtimeForCall.inflight--;
        this.cleanupReleasedExternalRuntime(this.externalRuntimeKey(message.owner));
      }
    }
  }

  private externalRuntimeKey(owner: ExternalNodeOwner): string { return `${owner.externalId}\0${owner.contextId}`; }

  private handleExternalExecRelease(owner: ExternalNodeOwner): void {
    if (this.negotiatedNodeProtocol !== 3 || !owner || owner.kind !== 'external'
      || typeof owner.externalId !== 'string' || typeof owner.contextId !== 'string') return;
    const key = this.externalRuntimeKey(owner);
    if (!this.releasedExternalOwners.has(key)) {
      const expiry = setTimeout(() => this.releasedExternalOwners.delete(key), 60 * 60_000);
      expiry.unref?.();
      this.releasedExternalOwners.set(key, expiry);
    }
    const runtime = this.externalExecRuntimes.get(key);
    if (!runtime) return;
    runtime.released = true;
    runtime.completed.clear();
    this.cleanupReleasedExternalRuntime(key);
  }

  private cleanupReleasedExternalRuntime(key: string): void {
    const runtime = this.externalExecRuntimes.get(key);
    if (!runtime || !runtime.released || runtime.inflight > 0 || runtime.uncertainRunning || runtime.manager.hasRunningExecs()) return;
    // Removing the registry or log while a command is still running would discard its real result.
    void runtime.manager.shutdown().then(async () => {
      if (runtime.manager.hasRunningExecs()) return;
      await fs.remove(runtime.root);
      if (this.externalExecRuntimes.get(key) === runtime) this.externalExecRuntimes.delete(key);
    }).catch(error => logger.warn({ err: error }, 'External exec artifact cleanup deferred'));
  }

  private async getExternalExecRuntime(owner: ExternalNodeOwner) {
    const key = this.externalRuntimeKey(owner);
    if (this.releasedExternalOwners.has(key)) throw new Error('External execution context has expired.');
    const existing = this.externalExecRuntimes.get(key);
    if (existing) return existing;
    const root = path.join(resolveNodeStateDir(this.credentialsFile), 'external-exec',
      crypto.createHash('sha256').update(owner.externalId).digest('hex'), owner.contextId);
    const runtime = { manager: undefined as unknown as PersistentExecManager,
      completed: new Map<string, { output: string; cwd: string }>(), released: false,
      root, inflight: 0, uncertainRunning: false };
    runtime.manager = new PersistentExecManager({
      nodeId: this.connectedNodeId || this.requestedName,
      registryPath: path.join(root, 'running.json'),
      getDefaultCwd: () => this.externalDefaultCwd,
      getExecTempDir: () => { throw new Error('External exec cannot use an Agent directory.'); },
      getExternalDefaultCwd: () => this.externalDefaultCwd,
      getExternalExecTempDir: () => path.join(root, 'logs'),
      onTrackingExpired: () => { runtime.uncertainRunning = true; },
      onRegistryIdle: () => this.cleanupReleasedExternalRuntime(key),
      completionDispatcher: async (entry, status) => {
        if (!entry.externalOwner) throw new Error('External exec lacks its owner.');
        if (runtime.released) return;
        const output = await runtime.manager.buildForegroundExecResult(entry, status);
        const cwd = await runtime.manager.getResolvedExecCwd(entry);
        runtime.completed.set(entry.id, { output, cwd });
        if (runtime.completed.size > 20) runtime.completed.delete(runtime.completed.keys().next().value!);
        await this.request('external_exec_completed', {
          owner: entry.externalOwner, execId: entry.id, completionCapability: entry.completionCapability, output, cwd,
        }, 15_000);
      },
    });
    this.externalExecRuntimes.set(key, runtime);
    await runtime.manager.initialize();
    return runtime;
  }

  private async handleExternalExecResultRequest(message: any): Promise<void> {
    const requestId = message.requestId;
    try {
      const owner: ExternalNodeOwner = message.owner;
      if (this.negotiatedNodeProtocol !== 3 || !owner || owner.kind !== 'external'
        || typeof owner.externalId !== 'string' || typeof owner.contextId !== 'string'
        || typeof message.execId !== 'string') throw new Error('Invalid external exec result request.');
      const runtime = this.externalExecRuntimes.get(this.externalRuntimeKey(owner));
      if (!runtime || runtime.released) throw new Error('Execution owner is unavailable.');
      const completed = runtime.completed.get(message.execId);
      if (completed !== undefined) {
        this.send({ type: 'external_exec_result_response', requestId, result: { state: 'completed', ...completed } });
        return;
      }
      const entry = runtime.manager.getRunningExec(message.execId);
      if (!entry || entry.externalOwner?.externalId !== owner.externalId || entry.externalOwner.contextId !== owner.contextId) {
        throw new Error('Execution ID is unavailable.');
      }
      const status = await runtime.manager.waitForExecCompletion(message.execId, 20);
      const output = status ? await runtime.manager.buildForegroundExecResult(entry, status)
        : await runtime.manager.buildBackgroundTimeoutResult(entry, 0);
      const cwd = await runtime.manager.getResolvedExecCwd(entry);
      this.send({ type: 'external_exec_result_response', requestId, result: { state: status ? 'completed' : 'running', output, cwd } });
    } catch {
      this.send({ type: 'external_exec_result_response', requestId, error: 'Execution is unavailable.' });
    }
  }

  private normalizeToolResult(rawResult: any): any {
    if (rawResult === undefined) {
      return { output: '(No output)' };
    }

    if (rawResult === null) {
      return { output: null };
    }

    if (typeof rawResult === 'string' || typeof rawResult === 'number' || typeof rawResult === 'boolean') {
      return { output: rawResult };
    }

    if (typeof rawResult === 'object') {
      return rawResult;
    }

    return { output: String(rawResult) };
  }

  private launchInfo(): Record<string, string> | undefined {
    const method = process.env.FOXWARM_NODE_LAUNCH_METHOD;
    if (!method) return undefined;
    // Main offers the reported address as the default when this Node is reconnected.
    const result: Record<string, string> = { method, platform: process.platform, mainUrl: this.host.replace(/\/+$/, '') };
    for (const [key, name] of Object.entries({ installDir: 'DIR', stateDir: 'STATE_DIR', sourceDir: 'SOURCE_DIR', composeFile: 'COMPOSE_FILE', envFile: 'ENV_FILE', mode: 'MODE', serviceScope: 'SERVICE_SCOPE' })) {
      const value = process.env[`FOXWARM_NODE_LAUNCH_${name}`];
      if (value) result[key] = value;
    }
    return result;
  }

  private send(data: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    } else {
      logger.warn('Cannot send message: WebSocket not connected');
    }
  }

  async sendSessionEvent(
    sessionId: string,
    message: string,
    eventType: 'background' | 'trigger' | 'onboot' = 'background',
    metadata?: NodeSessionEventMetadata,
  ): Promise<void> {
    if (!sessionId) {
      return;
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Remote node is not connected to master');
    }

    await this.request('session_event', {
      sessionId,
      eventType,
      message,
      ...(metadata?.eventId ? { eventId: metadata.eventId } : {}),
      ...(metadata?.execId ? { execId: metadata.execId } : {}),
      ...(metadata?.completionCapability ? { completionCapability: metadata.completionCapability } : {}),
      ...(Number.isFinite(metadata?.eventTimestamp) ? { eventTimestamp: metadata?.eventTimestamp } : {}),
    }, 15_000);
  }


  private handleCliResponse(message: any): void {
    const requestId = String(message.requestId || '');
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      logger.warn({ requestId }, 'Response for unknown cli-node request');
      return;
    }
    this.pendingRequests.delete(requestId);
    clearTimeout(pending.timeout);
    if (message.ok === false) {
      pending.reject(new Error(message.error || 'cli-node request failed'));
    } else {
      pending.resolve(message.result);
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private request(type: string, payload: Record<string, any> = {}, timeoutMs = 10000): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Remote node is not connected to master'));
    }
    const requestId = `cli_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`cli-node request ${type} timed out`));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timeout });
      this.send({ type, requestId, ...payload });
    });
  }

  async listBoundSessions(): Promise<CliNodeSessionSummary[]> {
    const result = await this.request('session_list_request');
    return Array.isArray(result?.sessions) ? result.sessions : [];
  }

  async getSessionHistory(sessionId: string, count = 30): Promise<{ session: CliNodeSessionSummary; messages: CliNodeHistoryMessage[]; totalMessages: number }> {
    return await this.request('session_history_request', { sessionId, count });
  }

  async sendSessionMessage(sessionId: string, message: string): Promise<void> {
    await this.request('session_send_message', { sessionId, message, eventType: 'trigger' });
  }

  async disconnect(): Promise<void> {
    this.explicitlyDisconnected = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    await this.stopLocalTriggerServer();
    await Promise.all([...this.externalExecRuntimes.values()].map(runtime => runtime.manager.shutdown()));
  }
}

function parseArgs(): NodeClientOptions {
  const args = process.argv.slice(2);
  const options: any = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--host' && i + 1 < args.length) {
      options.host = args[++i];
    } else if (arg === '--id' && i + 1 < args.length) {
      options.nodeId = args[++i];
    } else if (arg === '--token' && i + 1 < args.length) {
      options.token = args[++i];
    } else if (arg === '--auth-token' && i + 1 < args.length) {
      options.authToken = args[++i];
    } else if (arg === '--credentials-file' && i + 1 < args.length) {
      options.credentialsFile = args[++i];
    } else if (arg === '--local-trigger-port' && i + 1 < args.length) {
      options.localTriggerPort = Number(args[++i]);
    } else if (arg === '--no-local-trigger') {
      options.localTrigger = false;
    }
  }

  if (!options.host) {
    console.error('Error: --host is required');
    console.error('Usage: cli-node-client --host http://master:3001/ --id requested-name --token <pairing-token> [--credentials-file path] [--local-trigger-port <port>] [--no-local-trigger]');
    process.exit(1);
  }

  if (!options.token && !(options.authToken && options.nodeId) && !options.credentialsFile) {
    console.error('Error: provide --token, or (--auth-token with --id), or --credentials-file with stored node credentials');
    process.exit(1);
  }

  return options as NodeClientOptions;
}

async function main() {
  const options = parseArgs();
  setNodeProcessTitle(options.nodeId);
  const client = new NodeClient({
    ...options,
    onStatus: (event, detail) => {
      if (event === 'registered' || event === 'pair_approved') {
        setNodeProcessTitle(typeof detail?.nodeId === 'string' ? detail.nodeId : options.nodeId);
      }
    },
  });


  await client.startLocalTriggerServer();
  await client.connect();

  process.on('SIGINT', async () => {
    logger.info('Shutting down...');
    await client.disconnect();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    logger.info('Shutting down...');
    await client.disconnect();
    process.exit(0);
  });
}

function isClientCliEntrypoint(): boolean {
  const entryBase = process.argv[1] ? path.basename(process.argv[1]) : '';
  return entryBase === 'client.js'
    || entryBase === 'client.bundle.js'
    || entryBase === 'cli-node-client';
}

if (require.main === module && isClientCliEntrypoint()) {
  main().catch(err => {
    logger.error({ err }, 'Node client failed');
    process.exit(1);
  });
}
