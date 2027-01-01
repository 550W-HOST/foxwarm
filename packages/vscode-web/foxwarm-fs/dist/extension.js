var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

// src/extension.ts
var extension_exports = {};
__export(extension_exports, {
  FOXWARM_APP_SCHEMA_URI: () => FOXWARM_APP_SCHEMA_URI,
  FOXWARM_MODELS_SCHEMA_URI: () => FOXWARM_MODELS_SCHEMA_URI,
  activate: () => activate,
  buildFoxwarmNodeUriString: () => buildFoxwarmNodeUriString,
  deactivate: () => deactivate,
  getFoxwarmConfigSchemaContent: () => getFoxwarmConfigSchemaContent,
  getFoxwarmConfigSchemaUri: () => getFoxwarmConfigSchemaUri,
  isExactWorkspaceRoot: () => isExactWorkspaceRoot,
  normalizeConfigFilesResponse: () => normalizeConfigFilesResponse,
  normalizeFoxwarmOpenRequest: () => normalizeFoxwarmOpenRequest,
  normalizeWorkspaceRootsResponse: () => normalizeWorkspaceRootsResponse,
  parseFoxwarmUri: () => parseFoxwarmUri,
  registerFoxwarmConfigSchemas: () => registerFoxwarmConfigSchemas
});
module.exports = __toCommonJS(extension_exports);

// ../workSession.ts
var work = null;
async function bindWorkSession(commands2) {
  work = await commands2.executeCommand("foxwarm.workSession") ?? null;
  return work;
}
function sessionUrl(url) {
  if (!work) return url;
  const target = new URL(url);
  target.searchParams.set("sessionId", work.sessionId);
  if (!target.searchParams.has("nodeId")) target.searchParams.set("nodeId", work.nodeId);
  return target.toString();
}
function isWorkSession() {
  return work !== null;
}

// ../../shared/src/nodeIdentity.ts
var MAX_CORE_NODE_ID_LENGTH = 193;
function isCoreNodeId(value) {
  return typeof value === "string" && value.length <= MAX_CORE_NODE_ID_LENGTH && (/^[A-Za-z0-9._:-]{1,128}$/.test(value) || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value));
}

// ../../shared/src/codeFileTarget.ts
var AGENT_FILES_WORKSPACE = "@agent";
var AGENT_FILES_AUTHORITY = "agent-files";
var AGENT_FILES_DOCUMENT = "agent-files.code-workspace";
function codeWorkspaceKey(owner) {
  return owner.agentFiles ? AGENT_FILES_WORKSPACE : owner.nodeId;
}
function codeFileUri(target) {
  if (!target.path.startsWith("/") || !target.agentFiles && !isCoreNodeId(target.nodeId)) throw new Error("Invalid Code file target.");
  const authority = target.agentFiles ? AGENT_FILES_AUTHORITY : `node+${encodeURIComponent(target.nodeId)}`;
  return `foxwarm://${authority}${target.path.split("/").map(encodeURIComponent).join("/")}`;
}

// ../../shared/src/codeWorkspace.ts
var CODE_WORKSPACE_AUTHORITY = "workspace";
function codeWorkspaceNode(path) {
  const name = path.split("/").pop() || "";
  if (!name.startsWith("node-") || !name.endsWith(".code-workspace")) return void 0;
  try {
    const nodeId = decodeURIComponent(name.slice(5, -".code-workspace".length));
    return isCoreNodeId(nodeId) ? nodeId : void 0;
  } catch {
    return void 0;
  }
}
function codeWorkspaceDocumentName(uri) {
  if (uri.scheme !== "foxwarm" || uri.authority !== CODE_WORKSPACE_AUTHORITY) return void 0;
  const segments = uri.path.split("/").filter(Boolean);
  if (segments.length !== 1) return void 0;
  let name;
  try {
    name = decodeURIComponent(segments[0]);
  } catch {
    return void 0;
  }
  return name === AGENT_FILES_DOCUMENT || codeWorkspaceNode(name) ? name : void 0;
}

// src/extension.ts
var vscode3 = __toESM(require("vscode"));

// src/provider.ts
var vscode = __toESM(require("vscode"));

// src/foxwarmUri.ts
function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
function parseFoxwarmUri(uri) {
  if (uri.scheme !== "foxwarm") {
    throw new Error(`Unsupported URI scheme \`${uri.scheme}\`; expected \`foxwarm\`.`);
  }
  if (uri.authority.startsWith("node+")) {
    const nodeId2 = decodePathSegment(uri.authority.slice("node+".length));
    if (!nodeId2) {
      throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
    }
    const realPathSegments2 = uri.path.split("/").filter(Boolean).map(decodePathSegment);
    return {
      namespace: "node",
      nodeId: nodeId2,
      realPath: `/${realPathSegments2.join("/")}`
    };
  }
  if (uri.authority !== "node") {
    throw new Error(`Unsupported foxwarm URI authority \`${uri.authority}\`; expected \`node+<nodeId>\`.`);
  }
  const rawSegments = uri.path.split("/").filter(Boolean);
  if (rawSegments.length === 0) {
    throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
  }
  const nodeId = decodePathSegment(rawSegments[0]);
  if (!nodeId) {
    throw new Error(`Missing node id in foxwarm URI \`${uri.toString(true)}\`.`);
  }
  const realPathSegments = rawSegments.slice(1).map(decodePathSegment);
  const realPath = `/${realPathSegments.join("/")}`;
  return {
    namespace: "node",
    nodeId,
    realPath
  };
}
function fileTarget(uri) {
  if (uri.scheme === "foxwarm" && uri.authority === AGENT_FILES_AUTHORITY) return { agentFiles: true, realPath: uri.path };
  return parseFoxwarmUri(uri);
}
function buildFoxwarmNodeUriString(nodeId, realPath) {
  if (!isCoreNodeId(nodeId)) {
    throw new Error("nodeId must be a valid Core Node ID.");
  }
  if (!realPath.startsWith("/")) {
    throw new Error("realPath must be absolute.");
  }
  const encodedNodeId = encodeURIComponent(nodeId);
  const encodedPath = realPath.split("/").map((segment, index) => index === 0 ? "" : encodeURIComponent(segment)).join("/");
  return `foxwarm://node+${encodedNodeId}${encodedPath}`;
}

// src/openRequest.ts
function normalizeFoxwarmAbsolutePath(value, preserveSpacing = false) {
  if (typeof value !== "string") {
    throw new Error("Foxwarm path must be a string.");
  }
  const trimmed = preserveSpacing ? value : value.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\0")) {
    throw new Error("Foxwarm path must be an absolute POSIX path.");
  }
  const segments = [];
  for (const segment of trimmed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}
function normalizeLine(value, label) {
  if (value === void 0 || value === null) return void 0;
  if (!Number.isInteger(value) || Number(value) < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return Number(value);
}
function normalizeFoxwarmOpenRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Foxwarm open request.");
  }
  const request = value;
  if (request.agentFiles === true ? request.nodeId !== void 0 : !isCoreNodeId(request.nodeId)) {
    throw new Error("Foxwarm node id is invalid.");
  }
  const owner = request.agentFiles === true ? { agentFiles: true } : { nodeId: request.nodeId };
  const path = normalizeFoxwarmAbsolutePath(request.path, owner.agentFiles);
  if (request.kind === "addFolder") {
    return { kind: "addFolder", ...owner, path };
  }
  if (request.kind === "openFile") {
    const startLine = normalizeLine(request.startLine, "startLine");
    const startColumn = normalizeLine(request.startColumn, "startColumn");
    const endLine = normalizeLine(request.endLine, "endLine");
    if (startColumn !== void 0 && startLine === void 0) {
      throw new Error("startColumn requires startLine.");
    }
    if (startLine !== void 0 && endLine !== void 0 && endLine < startLine) {
      throw new Error("endLine must not be before startLine.");
    }
    return {
      kind: "openFile",
      ...owner,
      path,
      ...request.cwd !== void 0 ? { cwd: normalizeFoxwarmAbsolutePath(request.cwd, owner.agentFiles) } : {},
      ...startLine !== void 0 ? { startLine } : {},
      ...startColumn !== void 0 ? { startColumn } : {},
      ...endLine !== void 0 ? { endLine } : {}
    };
  }
  throw new Error("Unsupported Foxwarm open request kind.");
}

// src/workspaceRoots.ts
function normalizeRoot(value, kind) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Foxwarm ${kind} workspace root is missing.`);
  }
  const root = value;
  if (root.nodeId !== "master") {
    throw new Error(`Foxwarm ${kind} workspace root must use the master node.`);
  }
  return {
    kind,
    nodeId: "master",
    path: normalizeFoxwarmAbsolutePath(root.path)
  };
}
function normalizeConfigFile(value, kind) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Foxwarm ${kind} config file is missing.`);
  }
  const file = value;
  if (file.nodeId !== "master") {
    throw new Error(`Foxwarm ${kind} config file must use the master node.`);
  }
  return {
    kind,
    nodeId: "master",
    path: normalizeFoxwarmAbsolutePath(file.path)
  };
}
function normalizeWorkspaceRootsResponse(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Foxwarm workspace roots response.");
  }
  const response = value;
  if (response.version !== 1 || !response.roots || typeof response.roots !== "object" || Array.isArray(response.roots)) {
    throw new Error("Unsupported Foxwarm workspace roots response.");
  }
  const roots = response.roots;
  if (Object.keys(roots).length === 0) return null;
  const app = normalizeRoot(roots.app, "app");
  const data = normalizeRoot(roots.data, "data");
  if (app.path === data.path) {
    const sharedName = "Foxwarm App & Data";
    return {
      app: { ...app, name: sharedName },
      data: { ...data, name: sharedName }
    };
  }
  return {
    app: { ...app, name: "Foxwarm App" },
    data: { ...data, name: "Foxwarm Data" }
  };
}
function normalizeConfigFilesResponse(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Foxwarm workspace roots response.");
  }
  const response = value;
  if (response.version === 1 && response.configFiles === null) return null;
  if (response.version !== 1 || !response.configFiles || typeof response.configFiles !== "object" || Array.isArray(response.configFiles)) {
    throw new Error("Unsupported Foxwarm config files response.");
  }
  const files = response.configFiles;
  return {
    app: normalizeConfigFile(files.app, "app"),
    models: normalizeConfigFile(files.models, "models")
  };
}
function isExactWorkspaceRoot(uri, target) {
  try {
    const parsed = parseFoxwarmUri(uri);
    return parsed.nodeId === target.nodeId && normalizeFoxwarmAbsolutePath(parsed.realPath) === normalizeFoxwarmAbsolutePath(target.path);
  } catch {
    return false;
  }
}

// src/provider.ts
var API_PREFIX = "/api/vscode-web/fs";
function deriveApiBase(extensionUri) {
  if (extensionUri.scheme !== "http" && extensionUri.scheme !== "https") {
    return API_PREFIX;
  }
  const marker = "/vscode-web/extensions/foxwarm-fs";
  const markerIndex = extensionUri.path.indexOf(marker);
  const prefix = markerIndex >= 0 ? extensionUri.path.slice(0, markerIndex) : "";
  return `${extensionUri.scheme}://${extensionUri.authority}${prefix}${API_PREFIX}`;
}
function queryString(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== void 0) {
      search.set(key, String(value));
    }
  }
  return search.toString();
}
async function fetchRead(url) {
  let remainingSeconds = 5;
  for (; ; ) {
    const response = await fetch(url, { credentials: "include" });
    if (response.status !== 429) return response;
    const retryAfter = response.headers.get("Retry-After");
    if (!retryAfter || !/^\d+$/.test(retryAfter)) return response;
    const seconds = Number(retryAfter);
    if (seconds < 1 || seconds > remainingSeconds) return response;
    remainingSeconds -= seconds;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, seconds * 1e3));
  }
}
function mapFileSystemError(uri, status, code, message) {
  const detail = message ? `${message}

${uri.toString()}` : uri;
  switch (code || status) {
    case "FileNotFound":
    case 404:
      return vscode.FileSystemError.FileNotFound(detail);
    case "FileExists":
    case 409:
      return vscode.FileSystemError.FileExists(detail);
    case "FileNotADirectory":
      return vscode.FileSystemError.FileNotADirectory(detail);
    case "FileIsADirectory":
      return vscode.FileSystemError.FileIsADirectory(detail);
    case "NoPermissions":
    case 401:
    case 403:
      return vscode.FileSystemError.NoPermissions(detail);
    case "Unavailable":
    case 503:
      return vscode.FileSystemError.Unavailable(detail);
    default:
      return new vscode.FileSystemError(message || `Foxwarm filesystem request failed (${status}).`);
  }
}
var FoxwarmFileSystemProvider = class _FoxwarmFileSystemProvider {
  constructor(apiBase) {
    __publicField(this, "apiBase", apiBase);
    __publicField(this, "changeEmitter", new vscode.EventEmitter());
    __publicField(this, "onDidChangeFile", this.changeEmitter.event);
  }
  static fromExtensionContext(context) {
    return new _FoxwarmFileSystemProvider(deriveApiBase(context.extensionUri));
  }
  watch(_uri, _options) {
    return new vscode.Disposable(() => void 0);
  }
  async stat(uri) {
    return this.fetchJson(uri, "stat");
  }
  // A persisted workspace without a master Node is stat, read and written, nothing else.
  static refuseWorkspace(uri) {
    if (codeWorkspaceDocumentName(uri)) throw vscode.FileSystemError.NoPermissions(uri);
  }
  async readDirectory(uri) {
    _FoxwarmFileSystemProvider.refuseWorkspace(uri);
    const payload = await this.fetchJson(uri, "read-directory");
    return payload.entries.map((entry) => [entry.name, entry.type]);
  }
  async readFile(uri) {
    const response = await this.fetch(uri, "read-file");
    return new Uint8Array(await response.arrayBuffer());
  }
  async writeFile(uri, content, options) {
    await this.fetch(uri, "write-file", {
      method: "PUT",
      query: { create: options.create ? 1 : 0, overwrite: options.overwrite ? 1 : 0 },
      body: content,
      headers: { "Content-Type": "application/octet-stream" }
    });
    this.fireSoon({ type: vscode.FileChangeType.Changed, uri });
  }
  async createDirectory(uri) {
    _FoxwarmFileSystemProvider.refuseWorkspace(uri);
    await this.postJson(uri, "create-directory", {});
    this.fireSoon({ type: vscode.FileChangeType.Created, uri });
  }
  async delete(uri, options) {
    _FoxwarmFileSystemProvider.refuseWorkspace(uri);
    await this.postJson(uri, "delete", { recursive: options.recursive });
    this.fireSoon({ type: vscode.FileChangeType.Deleted, uri });
  }
  async rename(oldUri, newUri, options) {
    _FoxwarmFileSystemProvider.refuseWorkspace(oldUri);
    _FoxwarmFileSystemProvider.refuseWorkspace(newUri);
    const oldTarget = fileTarget(oldUri);
    const newTarget = fileTarget(newUri);
    if (codeWorkspaceKey(oldTarget) !== codeWorkspaceKey(newTarget)) {
      throw vscode.FileSystemError.NoPermissions(newUri);
    }
    const target = oldTarget.agentFiles ? { agentFiles: oldTarget.realPath } : { nodeId: oldTarget.nodeId };
    const response = await fetch(sessionUrl(`${this.apiBase}/rename?${queryString(target)}`), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nodeId: oldTarget.nodeId,
        oldPath: oldTarget.realPath,
        newPath: newTarget.realPath,
        overwrite: options.overwrite
      })
    });
    await this.ensureOk(newUri, response);
    this.fireSoon(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri }
    );
  }
  notifyExternalChange(uri) {
    this.fireSoon({ type: vscode.FileChangeType.Changed, uri });
  }
  async getWorkspaceRoots() {
    return normalizeWorkspaceRootsResponse(await this.getWorkspaceMetadata());
  }
  async getConfigFiles() {
    return normalizeConfigFilesResponse(await this.getWorkspaceMetadata());
  }
  async getWorkspaceMetadata() {
    const response = await fetchRead(`${this.apiBase}/workspace-roots`);
    if (!response.ok) {
      let message = `Foxwarm workspace root request failed (${response.status}).`;
      try {
        const payload = await response.json();
        if (typeof payload.error === "string" && payload.error) message = payload.error;
      } catch {
      }
      throw new Error(message);
    }
    return response.json();
  }
  async fetchJson(uri, operation) {
    const response = await this.fetch(uri, operation);
    return response.json();
  }
  async postJson(uri, operation, body) {
    await this.fetch(uri, operation, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }
  async fetch(uri, operation, init) {
    const workspace2 = codeWorkspaceDocumentName(uri);
    const location = workspace2 ? { codeWorkspace: workspace2 } : (() => {
      const target = fileTarget(uri);
      return target.agentFiles ? { agentFiles: target.realPath } : { nodeId: target.nodeId, path: target.realPath };
    })();
    const query = queryString({ ...location, ...init?.query });
    const url = sessionUrl(`${this.apiBase}/${operation}?${query}`);
    const response = init ? await fetch(url, { ...init, credentials: "include" }) : await fetchRead(url);
    await this.ensureOk(uri, response);
    return response;
  }
  async ensureOk(uri, response) {
    if (response.ok) {
      return;
    }
    let payload = {};
    try {
      payload = await response.json();
    } catch {
    }
    throw mapFileSystemError(uri, response.status, payload.code, payload.error);
  }
  fireSoon(...events) {
    this.changeEmitter.fire(events);
  }
};

// src/configSchemas.ts
var vscode2 = __toESM(require("vscode"));

// ../../shared/src/modelFields.json
var modelFields_default = {
  inputs: {
    contextLimit: {
      scope: "app",
      standard: 2e5,
      builtin: true,
      fingerprint: true,
      schema: { type: "integer", minimum: 1, description: "Context limit in tokens. Known models default to built-in values." }
    },
    maxOutput: {
      scope: "app",
      standard: 32768,
      builtin: true,
      fingerprint: true,
      schema: { type: "integer", minimum: 1, description: "Maximum output tokens requested from the provider. Known models default to built-in values. Provider-specific extraFields may override this value." }
    },
    providerImageOutputFormat: {
      scope: "app",
      standard: "webp",
      builtin: false,
      fingerprint: true,
      schema: { enum: ["webp", "jpeg"], description: "Format used for optimized input images: webp, or jpeg with PNG for transparent images." }
    },
    maxRequestImageBytes: {
      scope: "defaults",
      standard: 25165824,
      builtin: false,
      fingerprint: true,
      schema: { type: "integer", minimum: 1, maximum: 2147483647, description: "Budget in base64 bytes for images in Session history sent to Responses or Chat Completions. Older images become labels in batches. Native generated-image replay takes priority." }
    },
    maxRequestImages: {
      scope: "defaults",
      standard: 600,
      builtin: false,
      fingerprint: true,
      schema: { type: "integer", minimum: 1, maximum: 2147483647, description: "Maximum number of distinct input images from Session history in a Responses or Chat Completions request." }
    },
    imageInput: {
      scope: "defaults",
      standard: true,
      builtin: true,
      fingerprint: true,
      schema: { type: "boolean", default: true, description: "Whether the model accepts image input. Known models default to built-in values. When false, images stay in the Session but each request to this model sends a short text placeholder instead." }
    },
    audioInput: {
      scope: "defaults",
      standard: false,
      builtin: true,
      fingerprint: true,
      schema: { type: "boolean", default: false, description: "Whether the model accepts audio input. Known models on supporting official services default to built-in values. When false, audio stays in the Session but each request to this model sends a short text placeholder instead. Only OpenAI Responses providers send audio." }
    }
  },
  behavior: {
    asyncCompact: {
      scope: "provider",
      standard: true,
      builtin: false,
      fingerprint: true,
      schema: { type: "boolean", description: "Whether background compaction may use this provider or model. Model entries override the provider default." }
    },
    compactPrewarm: {
      scope: "provider",
      standard: "off",
      builtin: false,
      fingerprint: true,
      schema: { enum: ["off", "busy", "always"], description: "Warm the provider cache with the new history prefix after compaction. off (default) disables it; busy warms only while a turn is running; always also warms after idle compaction. Not allowed in defaults or on virtual routes; model entries override the provider default." }
    },
    idleCompactMinutes: {
      scope: "defaults",
      standard: 0,
      builtin: false,
      fingerprint: false,
      schema: { type: "number", minimum: 0, description: "Compact idle Sessions after this many minutes from their last provider request, before the provider prompt cache expires. Zero or omitted disables idle compaction. Model overrides provider, then defaults." }
    },
    idleCompactMinContextPercent: {
      scope: "defaults",
      standard: 0.5,
      builtin: false,
      fingerprint: false,
      schema: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "Minimum fraction of the context window the last request must exceed for idle compaction; default 0.5. Model overrides provider, then defaults." }
    },
    idleCompactSessions: {
      scope: "defaults",
      standard: ["*"],
      builtin: false,
      fingerprint: false,
      schema: { type: "array", items: { type: "string", pattern: "^(?:\\*(?:/main)?|[a-zA-Z0-9_-]+/\\*|(?=\\s*\\S)(?:[a-zA-Z0-9_-]+/)?[^/*\\u0000]+)$" }, description: 'Allow idle compaction for any matching Session ID. Use exact IDs, "agent/*" for one Agent, "*/main" for every main Session, or "*" for all. The main Agent uses bare IDs. Each list replaces the inherited list (model, provider, defaults). Default: all Sessions. Use [] for none.' }
    },
    disallowEmptyResponse: {
      scope: "provider",
      standard: false,
      builtin: false,
      fingerprint: true,
      schema: { type: "boolean", description: "Treat a completed response with no content and no tool calls as a retryable failure. Default false accepts it as a normal turn end. Model entries override the provider default." }
    }
  }
};

// ../../shared/src/toolAuthorizationPolicySchema.ts
var TOOL_AUTHORIZATION_OPERATIONS = [
  "env.read",
  "env.write",
  "env.exec",
  "env.browser",
  "env.tool",
  "node.list",
  "node.view",
  "node.select",
  "node.lifecycle",
  "node.trust",
  "session.list",
  "session.view",
  "session.send",
  "session.deliver",
  "session.create",
  "session.control",
  "session.manage",
  "history.read",
  "history.search",
  "agent.list",
  "agent.view",
  "skill.run_as",
  "agent.create",
  "agent.manage",
  "task.create",
  "task.list",
  "task.read",
  "task.update",
  "task.complete",
  "task.cancel",
  "task.assign",
  "timer.manage",
  "channel.send",
  "user.ask",
  "config.read",
  "config.write",
  "secret.use",
  "secret.manage",
  "secret.list",
  "connection.list",
  "mcp.call",
  "mcp.list",
  "mcp.manage",
  "mcp.subscribe",
  "image.generate",
  "model.request"
];
var operationFamilies = [...new Set(TOOL_AUTHORIZATION_OPERATIONS.map((op) => op.slice(0, op.indexOf(".")) + ".*"))];
var nonBlank = { type: "string", minLength: 1, pattern: "\\S" };
var scalar = { type: ["string", "number", "boolean", "null"] };
var scalarList = { type: "array", minItems: 1, maxItems: 64, items: scalar };
var nameList = { type: "array", minItems: 1, maxItems: 64, items: nonBlank };
var scalarMatcherObject = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    equals: { ...scalar, description: "Matches this exact value." },
    oneOf: { ...scalarList, description: "Matches any of these values." },
    exists: { type: "boolean", description: "Whether the value must be present (true) or absent (false)." }
  }
};
var matcher = { anyOf: [scalar, scalarList, scalarMatcherObject] };
var identity = { type: "string", pattern: "^\\s*[A-Za-z0-9._:/*-]+\\s*$" };
var identityPattern = {
  anyOf: [identity, { type: "array", minItems: 1, maxItems: 64, items: identity }]
};
var nodeMatcher = {
  description: "Node of the call's effect: an ID pattern (covering descendants), or exactly one of current, provider or exact.",
  anyOf: [
    identityPattern,
    {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
      properties: {
        current: { const: true, description: "The caller's current Node." },
        provider: { ...identityPattern, description: "Exact Provider IDs, without `*` or `/`." },
        exact: { ...identityPattern, description: "Literal Node IDs, without their descendants." }
      }
    }
  ]
};
var secretName = { type: "string", pattern: "^\\s*[a-z0-9._*-]+\\s*$" };
var secretsMatcher = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    anyOf: {
      description: "Secret name patterns using `*`.",
      anyOf: [secretName, { type: "array", minItems: 1, maxItems: 64, items: secretName }]
    },
    owned: { const: true, description: "Secrets owned by the caller's Agent." }
  }
};
var policyPath = {
  type: "string",
  minLength: 1,
  pattern: "^(?:[^$]|\\$(?!\\{[^}]+\\})|\\$\\{(?:agent\\.dir|agent\\.memoryDir|workspace|stateDir)\\})*$"
};
var pathMatcher = {
  type: "object",
  additionalProperties: false,
  anyOf: [{ required: ["allWithin"] }, { required: ["anyNotWithin"] }],
  properties: {
    arg: { description: "Path argument names; omitted selects every path of the call.", anyOf: [nonBlank, nameList] },
    allWithin: { ...policyPath, description: "Matches when every selected path is inside this directory." },
    anyNotWithin: { ...policyPath, description: "Matches when any selected path is outside this directory." }
  }
};
var sourceValue = { enum: ["builtin", "mcp", "node"] };
var toolSelector = {
  description: "Tool name, list of names, or a source/server/name selector.",
  anyOf: [
    nonBlank,
    nameList,
    {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        source: {
          anyOf: [
            sourceValue,
            { type: "array", minItems: 1, maxItems: 64, items: sourceValue },
            {
              type: "object",
              additionalProperties: false,
              minProperties: 1,
              properties: {
                equals: sourceValue,
                oneOf: { type: "array", minItems: 1, maxItems: 64, items: sourceValue },
                exists: { type: "boolean" }
              }
            }
          ]
        },
        server: { ...matcher, description: "MCP server name." },
        name: { ...matcher, description: "Tool name." }
      }
    }
  ]
};
var sessionRelation = { enum: ["parent", "child"] };
var sessionCondition = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    self: { const: true, description: "The calling Session." },
    sameAgent: { const: true, description: "A Session of the caller's Agent." },
    agent: { type: "string", pattern: "^[a-zA-Z0-9_-]+$", description: "A Session of the named Agent." },
    relation: {
      anyOf: [sessionRelation, { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: sessionRelation }]
    }
  }
};
var argumentMatcher = {
  anyOf: [
    scalar,
    scalarList,
    scalarMatcherObject,
    { type: "object", additionalProperties: false, required: ["session"], properties: { session: sessionCondition } },
    {
      type: "object",
      additionalProperties: false,
      required: ["agent"],
      properties: {
        agent: {
          type: "object",
          additionalProperties: false,
          required: ["sameAgent"],
          properties: { sameAgent: { type: "boolean" } }
        }
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["task"],
      properties: {
        task: { type: "object", additionalProperties: false, required: ["owned"], properties: { owned: { const: true } } }
      }
    }
  ]
};
var argsMatcher = {
  type: "object",
  maxProperties: 64,
  description: "Dotted argument names mapped to value matchers.",
  propertyNames: { pattern: "^(?!(?:.*\\.)?(?:__proto__|prototype|constructor)(?:\\.|$))[^.]+(?:\\.[^.]+)*$" },
  additionalProperties: argumentMatcher
};
var approval = {
  type: "object",
  additionalProperties: false,
  description: "Approval options of an ask rule.",
  properties: {
    timeoutSeconds: { type: "integer", minimum: 30, maximum: 604800, description: "Seconds before an unanswered request expires." },
    approvers: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      description: "Access identity IDs that may decide, in addition to the administrator.",
      items: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }
    }
  }
};
var action = { enum: ["allow", "ask", "deny"] };
var ruleCommon = {
  id: { ...nonBlank, description: "Unique rule ID. Omitted IDs are numbered by position." },
  enabled: { type: "boolean", default: true },
  action: { ...action, description: "Decision when this rule is the first enabled match." },
  reason: { type: "string", description: "Shown when the rule denies or asks." },
  approval
};
var approvalRequiresAsk = {
  if: { required: ["approval"] },
  then: { properties: { action: { const: "ask" } } }
};
var actionIs = (value) => ({ required: ["action"], properties: { action: { const: value } } });
var shorthandSelectors = ["agent", "session", "externalId", "tool", "node", "secrets", "args", "path"];
var toolRule = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    ...ruleCommon,
    agent: { ...matcher, description: "Caller's Agent." },
    session: { ...identityPattern, description: "Caller's Session ID pattern." },
    externalId: { ...matcher, description: "Verified inbound identity ID." },
    tool: toolSelector,
    node: nodeMatcher,
    secrets: { ...secretsMatcher, description: "Decides only the stored secrets a call would use." },
    args: argsMatcher,
    path: pathMatcher,
    match: {
      type: "object",
      additionalProperties: false,
      description: "Selectors in the original form. Not combined with top-level selectors.",
      properties: {
        agent: matcher,
        session: matcher,
        externalId: matcher,
        tool: toolSelector,
        targetNode: matcher,
        args: argsMatcher,
        path: pathMatcher
      }
    }
  },
  allOf: [
    approvalRequiresAsk,
    { not: { required: ["match"], anyOf: shorthandSelectors.map((key) => ({ required: [key] })) } },
    {
      not: {
        ...actionIs("ask"),
        anyOf: [{ required: ["externalId"] }, { required: ["match"], properties: { match: { required: ["externalId"] } } }]
      }
    },
    { not: { required: ["secrets", "externalId"] } }
  ]
};
var opName = { enum: ["*", ...operationFamilies, ...TOOL_AUTHORIZATION_OPERATIONS] };
var sessionTarget = {
  anyOf: [
    { type: "object", additionalProperties: false, required: ["session"], properties: { session: sessionCondition } },
    { type: "object", additionalProperties: false, required: ["id"], properties: { id: identityPattern } }
  ]
};
var operationRule = {
  type: "object",
  additionalProperties: false,
  required: ["op", "action"],
  properties: {
    ...ruleCommon,
    op: {
      description: "Operation, list of operations, family such as `env.*`, or `*`.",
      anyOf: [opName, { type: "array", minItems: 1, maxItems: 64, items: opName }]
    },
    agent: { ...matcher, description: "Caller's Agent." },
    session: { ...identityPattern, description: "Caller's Session ID pattern." },
    externalId: { ...matcher, description: "Verified inbound identity ID." },
    node: nodeMatcher,
    path: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        within: { ...policyPath, description: "The path is on master inside this directory." },
        notWithin: { ...policyPath, description: "The path is not on master inside this directory." }
      }
    },
    targetSession: sessionTarget,
    parent: sessionTarget,
    targetAgent: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
      properties: { self: { const: true }, descendant: { const: true }, id: identityPattern }
    },
    task: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
      properties: { owned: { const: true }, created: { const: true } }
    },
    channel: identityPattern,
    secret: secretsMatcher,
    mcp: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: { server: identityPattern, tool: identityPattern }
    },
    nodeTool: identityPattern,
    model: identityPattern,
    with: {
      type: "object",
      minProperties: 1,
      maxProperties: 16,
      description: "Operation attributes mapped to value matchers.",
      additionalProperties: matcher
    }
  },
  allOf: [
    approvalRequiresAsk,
    { not: { ...actionIs("ask"), required: ["action", "externalId"] } }
  ]
};
var TOOL_AUTHORIZATION_POLICY_SCHEMA = {
  $id: "https://foxwarm.dev/schemas/tool-authorization.json",
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Foxwarm tool authorization policy",
  type: "object",
  additionalProperties: false,
  required: ["version"],
  properties: {
    version: { const: 1 },
    defaultAction: { ...action, default: "allow", description: "Decision for internal calls no rule matches. Unmatched external calls are always denied." },
    skillRunGrants: {
      type: "array",
      maxItems: 64,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "skill", "runAs", "timeoutSecs", "callers"],
        properties: {
          id: nonBlank,
          skill: { type: "string", pattern: "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$" },
          runAs: nonBlank,
          timeoutSecs: { type: "number", exclusiveMinimum: 0, maximum: 4294967294e-3 },
          callers: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            items: {
              oneOf: [
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["agent"],
                  properties: { agent: { type: "string", pattern: "^[A-Za-z0-9_-]+$" }, session: nonBlank }
                },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["externalId"],
                  properties: { externalId: nonBlank }
                }
              ]
            }
          }
        }
      }
    },
    rules: {
      type: "array",
      maxItems: 256,
      description: "Ordered rules; the first enabled match decides.",
      items: {
        if: { type: "object", required: ["op"] },
        then: operationRule,
        else: toolRule
      }
    },
    script: {
      ...nonBlank,
      description: "Deterministic ToolScript that returns the complete ordered rule list. Cannot be combined with `rules`."
    },
    data: {
      description: "Static data passed to `script` as `data`. Requires `script`."
    }
  },
  allOf: [
    { not: { required: ["rules", "script"] } },
    { if: { required: ["data"] }, then: { required: ["script"] } }
  ]
};

// ../../shared/src/agentRulesSchema.ts
var CALLER_SELECTORS = ["agent", "session", "sessionPattern", "externalId"];
function withoutCallerSelectors(rule) {
  const copy = structuredClone(rule);
  const properties = copy.properties;
  for (const key of CALLER_SELECTORS) delete properties[key];
  const match = properties.match;
  if (match?.properties) for (const key of CALLER_SELECTORS) delete match.properties[key];
  return copy;
}
var policyRule = TOOL_AUTHORIZATION_POLICY_SCHEMA.properties.rules.items;
var AGENT_RULES_SCHEMA = {
  $id: "https://foxwarm.dev/schemas/agent-rules.json",
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Foxwarm Agent rule layer",
  description: "Ordered rules every tool call of this Agent and the Agents it creates must pass, or a `{ script, data? }` generator; a final rule with only `action: deny` makes the layer an allowlist.",
  oneOf: [
    {
      type: "array",
      maxItems: TOOL_AUTHORIZATION_POLICY_SCHEMA.properties.rules.maxItems,
      items: {
        if: policyRule.if,
        then: withoutCallerSelectors(policyRule.then),
        else: withoutCallerSelectors(policyRule.else)
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["script"],
      properties: {
        script: {
          type: "string",
          minLength: 1,
          pattern: "\\S",
          description: "Deterministic ToolScript that returns this layer's ordered rule list."
        },
        data: {
          description: "Static data passed to `script` as `data`."
        }
      }
    }
  ]
};

// ../../shared/src/configSchemas.ts
var CONCRETE_PROVIDER_TYPES = [
  "openai-completions",
  "openai-responses",
  "openai-ws",
  "openai",
  "anthropic"
];
var VIRTUAL_PROVIDER_TYPES = [
  "session-hash",
  "failover"
];
var KNOWN_PROVIDER_TYPES = [
  ...CONCRETE_PROVIDER_TYPES,
  ...VIRTUAL_PROVIDER_TYPES
];
var knownProviderType = {
  anyOf: [
    { enum: KNOWN_PROVIDER_TYPES },
    { const: "" }
  ],
  description: "Provider protocol or virtual routing strategy. Omit or leave empty to use the OpenAI protocol."
};
var KNOWN_SERVICE_IDS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "xai",
  "kimi",
  "kimi-cn",
  "zhipu",
  "zai",
  "qwen",
  "qwen-cn",
  "minimax",
  "minimax-cn",
  "mistral",
  "groq",
  "ollama",
  "lmstudio"
];
var SERVICES_BY_DEFAULT_PROVIDER_TYPE = {
  "openai-responses": ["openai", "xai"],
  anthropic: ["anthropic", "minimax", "minimax-cn"],
  "openai-completions": ["google", "deepseek", "openrouter", "kimi", "kimi-cn", "zhipu", "zai", "qwen", "qwen-cn", "mistral", "groq", "ollama", "lmstudio"]
};
var noExplicitProviderType = {
  allOf: [
    {
      anyOf: [
        { not: { required: ["providerType"] } },
        { properties: { providerType: { enum: ["", null, false] } } }
      ]
    },
    {
      anyOf: [
        { not: { required: ["provider"] } },
        { properties: { provider: { enum: ["", null, false] } } }
      ]
    }
  ]
};
var effectiveProviderTypeIs = (providerType) => {
  const branches = [
    {
      required: ["providerType"],
      properties: { providerType: { const: providerType } }
    },
    {
      required: ["provider"],
      properties: { provider: { const: providerType } },
      anyOf: [
        { not: { required: ["providerType"] } },
        { properties: { providerType: { enum: ["", null, false] } } }
      ]
    }
  ];
  const defaultServices = SERVICES_BY_DEFAULT_PROVIDER_TYPE[providerType];
  if (defaultServices?.length) {
    branches.push({
      required: ["service"],
      properties: { service: { enum: defaultServices } },
      ...noExplicitProviderType
    });
  }
  return { anyOf: branches };
};
var positiveInteger = {
  type: "integer",
  minimum: 1
};
var openaiWebSearchOptions = {
  type: "object",
  additionalProperties: true,
  description: "Hosted web search for Responses and Anthropic Messages. Domain and location settings apply to both protocols.",
  properties: {
    enabled: { type: "boolean", description: "Enable hosted web search for eligible conversation and compaction requests." },
    toolChoice: { enum: ["auto", "required"], description: "Responses tool-selection mode when hosted search is enabled." },
    searchContextSize: { enum: ["low", "medium", "high"], description: "Amount of search context requested from OpenAI." },
    allowedDomains: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional domain filter for web search." },
    userLocation: {
      type: "object",
      additionalProperties: true,
      properties: {
        type: { const: "approximate" },
        country: { type: "string" },
        city: { type: "string" },
        region: { type: "string" },
        timezone: { type: "string" }
      }
    }
  }
};
var openaiWebSearchConfig = {
  oneOf: [
    { type: "boolean" },
    openaiWebSearchOptions
  ],
  description: "Hosted web search for Responses and Anthropic Messages. Use true/false for defaults or an object for tuning."
};
var openaiImageGenerationPricing = {
  type: "object",
  required: ["input", "imageInput", "output"],
  additionalProperties: false,
  description: "Image model prices in USD per million tokens, used with api images. Set all three rates. Without pricing, image requests record no cost. Changing prices doesn't recalculate saved costs.",
  properties: {
    input: { type: "number", minimum: 0, description: "USD per million text input tokens." },
    imageInput: { type: "number", minimum: 0, description: "USD per million reference-image input tokens." },
    output: { type: "number", minimum: 0, description: "USD per million output tokens." }
  }
};
var openaiImageGenerationOptions = {
  type: "object",
  additionalProperties: true,
  description: "Opt-in OpenAI Responses hosted image generation settings. Ignored by non-Responses providers.",
  properties: {
    enabled: { type: "boolean", description: "Enable the hosted image_generation tool for eligible Responses requests." },
    mode: { enum: ["hosted", "separate", "isolated"], description: "Hosted uses the conversation request. Separate uses generate_image with a reasoning-free request. Isolated is a legacy alias for separate." },
    api: { enum: ["responses", "images"], description: "API used in separate mode. responses (default) sends a Responses request with the image tool; images calls the Images API and requires model." },
    model: { type: "string", minLength: 1, description: "Image model. Required when api is images; for responses, omit it to use the provider default." },
    action: { enum: ["auto", "generate", "edit"], description: "Hosted image action. Defaults to auto." },
    size: { type: "string", minLength: 1, description: "Requested output size for the hosted image model." },
    quality: { enum: ["auto", "low", "medium", "high", "xhigh", "max"], description: "Requested output quality." },
    background: { enum: ["auto", "opaque", "transparent"], description: "Requested output background." },
    outputFormat: { enum: ["png", "jpeg", "webp"], description: "Requested output image format." },
    outputCompression: { type: "integer", minimum: 0, maximum: 100, description: "Output compression percentage where the provider supports it." },
    pricing: openaiImageGenerationPricing
  }
};
var openaiImageGenerationConfig = {
  oneOf: [
    { type: "boolean" },
    openaiImageGenerationOptions
  ],
  description: "Opt-in OpenAI Responses hosted image generation settings. Use true/false for defaults or an object for tuning. Ignored by non-Responses providers."
};
var modelEffortConfig = {
  type: "object",
  additionalProperties: true,
  description: "First-class reasoning effort capabilities and default for this provider or model.",
  properties: {
    allowed: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { enum: ["none", "low", "medium", "high", "xhigh", "max"] },
      description: "Effort levels accepted for this provider/model. Model-level values replace the provider list."
    },
    default: {
      enum: ["none", "low", "medium", "high", "xhigh", "max"],
      description: "Effort used when a request does not select one. Defaults to high."
    }
  }
};
var textRedaction = {
  description: "Replace detected private text before sending it to the model and restore known placeholders in ordinary output. Defaults to disabled; options inherit field by field from defaults to provider to model.",
  anyOf: [
    { type: "boolean" },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: false },
        endpoint: { type: "string", pattern: "^https?://", description: "Full URL of the text classification endpoint. Required when enabled." },
        apiKey: { type: "string", description: "Optional Bearer credential for the detection service." },
        threshold: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
        timeoutMs: { type: "integer", minimum: 1, maximum: 2147483647, default: 3e4 },
        maxConcurrency: { type: "integer", minimum: 1, maximum: 64, default: 1, description: "Detection requests sent to this endpoint at once, shared by all Sessions. Use 1 for a service that handles one request at a time without queueing." },
        batchBytes: { type: "integer", minimum: 0, maximum: 262144, default: 0, description: "Combine short texts into detection requests of up to this many bytes. 0 sends each text separately. Combined texts give the detector more context, so results can differ slightly." },
        keepValues: { type: "array", items: { type: "string", pattern: "\\S" }, default: [], description: "Values never replaced, such as project or product names the detector mistakes for personal data. Matching ignores case. A list replaces the inherited list. Foxwarm's own names, such as channel platforms and message tags, are always kept." },
        excludeLabels: { type: "array", items: { type: "string", pattern: "\\S" }, default: ["private_date", "private_url"], description: "Detection labels to leave unchanged. A list replaces the inherited one; an empty list redacts every label." }
      }
    }
  ]
};
var defaultTextRedaction = {
  ...textRedaction,
  anyOf: [textRedaction.anyOf[0], {
    ...textRedaction.anyOf[1],
    properties: {
      ...textRedaction.anyOf[1].properties,
      knownLabels: {
        anyOf: [{ type: "array", items: { type: "string", pattern: "\\S" } }, { const: "all" }],
        default: ["private_email", "private_phone", "private_address"],
        description: 'Labels whose detected values are also masked wherever they appear later, in every Session. Use [] to turn this off, or "all" for every label. Only valid under defaults.textRedaction.'
      }
    }
  }]
};
var wsConnectionProperties = {
  wsSteering: { type: "boolean", default: false, description: "Steer eligible queued input into the response in progress with `response.steer`, instead of waiting for the next step. Enable only for endpoints that support it; off by default." },
  wsKeepAliveMs: { type: "integer", minimum: 0, maximum: 2147483647, default: 3e4, description: "Heartbeat interval in milliseconds for new openai-ws connections. Set to 0 to disable heartbeats." },
  wsIdleTimeoutMs: { type: "integer", minimum: 1, maximum: 2147483647, default: 6e5, description: "How long an openai-ws connection can stay idle after release, in milliseconds." },
  wsMaxAgeMs: { type: "integer", minimum: 1, maximum: 2147483647, default: 36e5, description: "Maximum age in milliseconds for reusing an openai-ws connection. OpenAI closes connections after 60 minutes." },
  wsMaxIdleConnections: { type: "integer", minimum: 0, maximum: 2147483647, default: 5, description: "Maximum idle openai-ws connections to keep per concrete model. The least recently used are closed first. Set to 0 to disable reuse." }
};
var behavior = Object.entries(modelFields_default.behavior);
var behaviorDefaults = Object.fromEntries(behavior.filter(([, f]) => f.scope !== "provider").map(([key, f]) => [key, f.schema]));
var behaviorOverrides = Object.fromEntries(behavior.filter(([, f]) => f.scope === "provider").map(([key, f]) => [key, f.schema]));
var { disallowEmptyResponse, ...providerBehavior } = behaviorOverrides;
var inputs = modelFields_default.inputs;
var modelDefaultProperties = {
  ...wsConnectionProperties,
  retryIntervalsMs: { type: "array", minItems: 1, items: { type: "integer", minimum: 0, maximum: 2147483647 }, default: [2e3, 5e3, 1e4, 2e4, 4e4, 6e4], description: "Delays in milliseconds for successive LLM retries; later retries reuse the last entry. Model overrides provider, then defaults. Virtual providers use only their own value or defaults; an alias uses those of its model. Saves apply to the next retry wait; an active wait keeps its deadline." },
  textRedaction,
  contextLimit: inputs.contextLimit.schema,
  ...behaviorDefaults,
  maxOutput: inputs.maxOutput.schema,
  providerImageOutputFormat: inputs.providerImageOutputFormat.schema,
  maxRequestImageBytes: inputs.maxRequestImageBytes.schema,
  maxRequestImages: inputs.maxRequestImages.schema,
  imageInput: inputs.imageInput.schema,
  audioInput: inputs.audioInput.schema
};
var tokenRates = {
  cached: { type: "number", minimum: 0, description: "USD per million cached input tokens." },
  input: { type: "number", minimum: 0, description: "USD per million uncached input tokens." },
  output: { type: "number", minimum: 0, description: "USD per million output tokens, including reasoning." },
  cacheWrite: { type: "number", minimum: 0, description: "USD per million 30-minute cache-write tokens. Defaults to the input rate." },
  cacheWrite12h: { type: "number", minimum: 0, description: "USD per million 12-hour cache-write tokens. Defaults to the input rate." }
};
var pricing = {
  type: "object",
  required: ["cached", "input", "output"],
  additionalProperties: false,
  description: "Estimated USD rates. Token rates, including cache writes and image generation, are per million tokens. Web search is per billable call. Set cached, input and output on each model or on a concrete provider with no models. Known models default to built-in list prices unless disabled by provider listPrices. Price changes apply to new requests.",
  properties: {
    ...tokenRates,
    webSearchPerCall: { type: "number", minimum: 0, description: "USD per billable web search request." },
    imageGeneration: {
      type: "object",
      additionalProperties: false,
      required: ["model", "textInput", "cachedTextInput", "imageInput", "cachedImageInput", "imageOutput"],
      description: "Responses image tool prices in USD per million tokens, for the named imageGeneration.model.",
      properties: {
        model: { type: "string", minLength: 1 },
        textInput: { type: "number", minimum: 0 },
        cachedTextInput: { type: "number", minimum: 0 },
        imageInput: { type: "number", minimum: 0 },
        cachedImageInput: { type: "number", minimum: 0 },
        imageOutput: { type: "number", minimum: 0 }
      }
    },
    longContext: {
      type: "object",
      additionalProperties: false,
      required: ["cached", "input", "output"],
      oneOf: [{ required: ["above"] }, { required: ["aboveInputTokens"] }],
      properties: { above: positiveInteger, aboveInputTokens: { type: "integer", minimum: 1, description: "Apply these rates to the whole request when total reported input exceeds this threshold." }, ...tokenRates }
    }
  }
};
var listPrices = {
  oneOf: [
    { type: "boolean" },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        scale: { type: "number", minimum: 0, description: "Multiplier applied to built-in list prices for this provider." },
        longContext: { type: "boolean", description: "Whether built-in long-context rates apply on this provider. Default true." }
      }
    }
  ],
  description: "Control built-in list prices on this provider: false disables them, or an object with scale and/or longContext. Per-model pricing overrides this."
};
var modelOverrideProperties = {
  ...modelDefaultProperties,
  pricing,
  ...behaviorOverrides,
  streamContentInactivityTimeoutMs: { type: "integer", minimum: 1, maximum: 2147483647, default: 6e4, description: "Streaming output inactivity timeout in milliseconds. Model overrides provider; default 60000. First-output timeout and explicit caller deadline remain independent. Safety buffering uses at least 600000." },
  effort: modelEffortConfig,
  historyReasoningField: {
    enum: ["reasoning_content", "reasoning"],
    description: "Assistant-history reasoning field used by this Chat Completions provider/model. Known models default to built-in values; otherwise defaults to reasoning_content."
  },
  messageThreads: { type: "boolean", description: "Anthropic Messages: continue Session turns through a server-side message thread, sending only new messages. Needs a provider or relay that passes the message threads beta through. Not eligible for zero data retention. Model entries override the provider default. Default false." },
  perMessageEffort: { type: "boolean", description: "Anthropic Messages and OpenAI Responses: send effort changes within the conversation so they keep the prompt cache. Known models on supporting official services default to built-in values; otherwise default false. Model entries override the provider default." },
  keepReasoningOnError: { type: "boolean", description: "Override the provider default for retaining completed encrypted reasoning after a failed normal Responses stream. False disables retention; this does not resume provider execution." },
  extraFields: { type: "object", additionalProperties: true, description: "Provider-specific request fields." },
  extraHeaders: { type: "object", additionalProperties: true, description: "Provider-specific HTTP headers. Values are passed through to the canonical backend loader." },
  webSearch: openaiWebSearchConfig,
  imageGeneration: openaiImageGenerationConfig
};
var modelItem = {
  anyOf: [
    { type: "string" },
    {
      type: "object",
      required: ["id"],
      not: { anyOf: ["sameProviderAs", "service", "listPrices", "apiKeyFile"].map((field) => ({ required: [field] })) },
      additionalProperties: true,
      properties: {
        id: { type: "string", minLength: 1, description: "Internal model identifier used for selection and history attribution." },
        baseUrl: { type: "string", pattern: "^https?://", description: "Override the API base URL for this model. The provider protocol, key and headers still apply unless the key or headers are overridden." },
        apiKey: { type: "string", pattern: "\\S", description: "Override the provider credential for this model. Accepts a ${secret:NAME} reference." },
        upstreamModelId: { type: "string", pattern: "\\S", description: "Optional model identifier sent to the upstream provider. Omitted uses id; internal selection and history keep id." },
        knownAs: { type: "string", pattern: "\\S", description: "Optional built-in model ID to borrow default limits, capabilities and list prices from." },
        sameModelAs: { type: "string", pattern: "\\S", description: "Compatible native history model: a whole local model ID or provider/model key. Takes precedence over sameProviderAs; keeps model settings and attribution separate." },
        ...modelOverrideProperties
      }
    }
  ]
};
function restrictProviderFields(providerType, fields) {
  const present = fields.map((field) => ({ required: [field] }));
  const modelList = { type: "array", contains: { type: "object", anyOf: present } };
  return {
    if: { not: effectiveProviderTypeIs(providerType) },
    then: { not: { anyOf: [
      ...present,
      { required: ["models"], properties: { models: modelList } },
      { required: ["model"], properties: { model: modelList } }
    ] } }
  };
}
var SERVICE_PROTOCOL_GROUPS = [
  { services: ["openai"], protocols: ["openai", "openai-responses", "openai-ws", "openai-completions"] },
  { services: ["anthropic", "minimax", "minimax-cn"], protocols: ["anthropic"] },
  { services: ["deepseek"], protocols: ["openai-completions", "anthropic"] },
  { services: ["xai"], protocols: ["openai", "openai-responses", "openai-completions"] },
  { services: ["google", "openrouter", "kimi", "kimi-cn", "zhipu", "zai", "qwen", "qwen-cn", "mistral", "groq", "ollama", "lmstudio"], protocols: ["openai-completions"] }
];
var serviceProtocolRules = SERVICE_PROTOCOL_GROUPS.map(({ services, protocols }) => {
  const allowedWithEmpty = [...protocols, ""];
  return {
    if: {
      required: ["service"],
      properties: { service: { enum: services } }
    },
    then: {
      properties: {
        providerType: { anyOf: [{ enum: allowedWithEmpty }, { type: "null" }, { const: false }] },
        provider: { anyOf: [{ enum: allowedWithEmpty }, { type: "null" }, { const: false }] }
      }
    }
  };
});
var concreteOnly = [
  "models",
  "model",
  "service",
  "listPrices",
  "knownAs",
  "baseUrl",
  "apiKey",
  "requestCompression",
  "extraFields",
  "extraHeaders",
  "webSearch",
  "imageGeneration",
  ...Object.keys(inputs),
  "textRedaction",
  "pricing",
  "streamContentInactivityTimeoutMs",
  "effort",
  "historyReasoningField",
  ...Object.keys(modelFields_default.behavior),
  "keepReasoningOnError",
  "perMessageEffort",
  "sameProviderAs"
];
var providerObjectEntry = {
  type: "object",
  additionalProperties: true,
  not: { anyOf: ["upstreamModelId", "sameModelAs", "knownAs"].map((field) => ({ required: [field] })) },
  properties: {
    service: { enum: KNOWN_SERVICE_IDS, description: "Built-in service shorthand (for example openai, anthropic, google, deepseek). Supplies baseUrl and default providerType; cannot be combined with baseUrl." },
    providerType: knownProviderType,
    provider: { ...knownProviderType, deprecated: true, description: "Legacy spelling for providerType. Prefer providerType." },
    baseUrl: { type: "string", description: "Provider API base URL." },
    apiKey: { type: "string", description: "Provider credential. Keep this file private." },
    listPrices,
    sameProviderAs: { type: "string", pattern: "\\S", description: "Concrete provider whose same internal model IDs have compatible native history. Does not inherit connection settings, tools or prices." },
    models: { type: "array", items: modelItem, description: "Preferred provider model list." },
    model: {
      deprecated: true,
      description: "Legacy spelling for models. Prefer models.",
      anyOf: [
        { type: "string" },
        { type: "array", items: modelItem }
      ]
    },
    ...modelDefaultProperties,
    pricing,
    streamContentInactivityTimeoutMs: modelOverrideProperties.streamContentInactivityTimeoutMs,
    effort: modelEffortConfig,
    historyReasoningField: modelOverrideProperties.historyReasoningField,
    ...providerBehavior,
    requestCompression: { enum: ["gzip", "br"], description: "Optional request-body compression." },
    disallowEmptyResponse,
    messageThreads: modelOverrideProperties.messageThreads,
    perMessageEffort: modelOverrideProperties.perMessageEffort,
    keepReasoningOnError: { type: "boolean", default: false, description: "Provider default for retaining completed encrypted reasoning after a failed normal Responses stream. Model entries may override it; this does not resume provider execution." },
    extraFields: modelOverrideProperties.extraFields,
    extraHeaders: modelOverrideProperties.extraHeaders,
    webSearch: modelOverrideProperties.webSearch,
    imageGeneration: modelOverrideProperties.imageGeneration,
    targets: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true, description: "Concrete model keys used by a virtual provider." },
    failureThreshold: { ...positiveInteger, description: "Consecutive failures before a non-final failover target cools down." },
    cooldownMs: { ...positiveInteger, description: "Failover cooldown duration in milliseconds." }
  },
  allOf: [
    {
      if: { required: ["service"] },
      then: { not: { required: ["baseUrl"] } }
    },
    ...serviceProtocolRules,
    {
      if: effectiveProviderTypeIs("session-hash"),
      then: {
        required: ["targets"],
        properties: { targets: { minItems: 1 } },
        not: { anyOf: [...concreteOnly, "failureThreshold", "cooldownMs"].map((field) => ({ required: [field] })) }
      }
    },
    {
      if: effectiveProviderTypeIs("failover"),
      then: {
        required: ["targets"],
        properties: { targets: { minItems: 2 } },
        not: { anyOf: concreteOnly.map((field) => ({ required: [field] })) }
      }
    },
    {
      if: { not: { anyOf: [effectiveProviderTypeIs("session-hash"), effectiveProviderTypeIs("failover")] } },
      then: {
        not: { anyOf: ["targets", "failureThreshold", "cooldownMs"].map((field) => ({ required: [field] })) }
      }
    },
    restrictProviderFields("anthropic", ["messageThreads"]),
    restrictProviderFields("openai-completions", ["historyReasoningField"]),
    restrictProviderFields("openai-ws", Object.keys(wsConnectionProperties)),
    {
      if: {
        anyOf: [
          { required: ["models"], properties: { models: { type: "array", minItems: 1 } } },
          { required: ["model"], properties: { model: { anyOf: [{ type: "array", minItems: 1 }, { type: "string", minLength: 1 }] } } }
        ]
      },
      then: { not: { required: ["pricing"] } }
    }
  ]
};
var providerEntry = {
  oneOf: [
    {
      type: "string",
      pattern: "\\S",
      description: "Alias for one concrete model, written as its model key. Selecting the alias behaves like selecting that model."
    },
    providerObjectEntry
  ]
};
var MODELS_CONFIG_SCHEMA = {
  $id: "https://foxwarm.dev/schemas/models-config.json",
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Foxwarm models configuration",
  type: "object",
  additionalProperties: true,
  properties: {
    default: { type: "string", minLength: 1, description: "Default concrete or virtual model key." },
    defaultEffort: { enum: modelEffortConfig.properties.default.enum, description: "Reasoning effort for sessions without an override. Unsupported levels use the model default." },
    defaultChildModel: { type: "string", minLength: 1, description: "Model key for new child sessions when the parent has no child model override." },
    defaultChildEffort: { enum: modelEffortConfig.properties.default.enum, description: "Reasoning effort for new child sessions when the parent has no child effort override." },
    live: {
      type: "object",
      additionalProperties: false,
      required: ["baseUrl"],
      description: "Optional independent GPT-Live WebRTC connection. It does not inherit a conversation provider, chat fallback or routing settings; a missing API key makes Live unavailable.",
      properties: {
        baseUrl: { type: "string", pattern: "^https?://", description: "Absolute API root URL, without /live/sessions. Must use https except for a loopback address." },
        apiKey: { type: "string", description: "Live API key. Keep this file private or use a ${secret:NAME} reference." },
        model: { enum: ["gpt-live-1.2"], default: "gpt-live-1.2", description: "Supported Live model; defaults to gpt-live-1.2." },
        iceServers: {
          type: "array",
          description: "Optional WebRTC ICE servers. Each entry accepts only urls, username and credential.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["urls"],
            properties: {
              urls: {
                anyOf: [
                  { type: "string", minLength: 1 },
                  { type: "array", minItems: 1, items: { type: "string", minLength: 1 } }
                ],
                description: "STUN or TURN URL, or a list of them."
              },
              username: { type: "string", description: "Optional TURN username." },
              credential: { type: "string", description: "Optional TURN credential. Accepts a ${secret:NAME} reference." }
            }
          }
        }
      }
    },
    defaults: {
      type: "object",
      additionalProperties: false,
      description: "Default model settings. Concrete providers and model entries may override these values.",
      properties: { ...modelDefaultProperties, textRedaction: defaultTextRedaction }
    },
    providers: {
      type: "object",
      minProperties: 1,
      additionalProperties: providerEntry,
      description: "Preferred provider map."
    },
    models: {
      type: "object",
      minProperties: 1,
      additionalProperties: providerEntry,
      deprecated: true,
      description: "Legacy root spelling for providers. Prefer providers."
    }
  },
  anyOf: [{ required: ["providers"] }, { required: ["models"] }]
};
var guestAgent = {
  type: "object",
  additionalProperties: true,
  required: ["agentId"],
  properties: {
    agentId: { type: "string" },
    mode: { enum: ["single", "inherited"] },
    template: { type: "string", description: "Agent whose rules apply to this channel's guest Agents." },
    isolated: { type: "boolean" },
    node: { type: "string" }
  }
};
var channelCommonProperties = {
  type: {
    anyOf: [
      { enum: ["telegram", "matrix", "wework", "weixin", "qqbot"] },
      { type: "string" }
    ],
    description: "Known managed channel type or a custom channel type."
  },
  enabled: { type: "boolean" },
  channelProgress: {
    oneOf: [
      { const: false },
      {
        type: "object",
        additionalProperties: false,
        required: ["intervalMs"],
        properties: {
          intervalMs: { type: "integer", minimum: 3e4, maximum: 18e5 }
        }
      }
    ],
    description: "Best-effort ordinary-text tool progress. Omission or false disables it."
  },
  allowedUsers: { type: "array", items: { type: "string" } },
  guestAgent
};
var channelPropertiesByType = {
  telegram: {
    botToken: { type: "string" },
    mainAttachUser: { type: "string" }
  },
  matrix: {
    homeserver: { type: "string" },
    accessToken: { type: "string" },
    botUserId: { type: "string" }
  },
  wework: {
    webhookUrl: { type: "string" },
    token: { type: "string" },
    encodingAESKey: { type: "string" },
    listenPort: { type: "integer", minimum: 1, maximum: 65535 },
    listenPath: { type: "string" },
    selfName: { type: "string" },
    aibot: {
      type: "object",
      additionalProperties: true,
      properties: {
        stream: { type: "boolean" },
        streamMaxContentBytes: { type: "integer", minimum: 1 },
        websocket: {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            botId: { type: "string" },
            secret: { type: "string" },
            url: { type: "string" },
            heartbeatMs: { type: "integer", minimum: 1 },
            reconnectMs: { type: "integer", minimum: 1 }
          }
        }
      }
    }
  },
  weixin: {
    baseUrl: { type: "string" },
    token: { type: "string" },
    routeTag: { type: "string" },
    allowAllUsers: { type: "boolean" },
    longPollTimeoutMs: { type: "integer", minimum: 1 },
    loginBotType: { type: "string" }
  },
  qqbot: {
    appId: { type: "string" },
    clientSecret: { type: "string" },
    requireMention: { type: "boolean", description: "Require @mention in QQ groups; defaults to true." },
    groupContextLimit: { type: "integer", minimum: 0, maximum: 50, description: "Prior QQ group messages retained as untrusted context; defaults to 10." },
    groupBatchWindowMs: {
      anyOf: [
        { const: 0 },
        { type: "integer", minimum: 250, maximum: 3e4 }
      ],
      description: "Fixed non-sliding ordinary QQ group batch window in milliseconds; defaults to 5000 and 0 disables batching."
    },
    allowAllUsers: { type: "boolean" },
    media: {
      type: "object",
      additionalProperties: true,
      properties: {
        imageMaxBytes: { type: "integer", minimum: 1, maximum: 20971520, description: "Safe inline-image threshold; larger images fall back to generic files." },
        fileMaxBytes: { type: "integer", minimum: 1, maximum: 209715200, description: "Bounded inbound/fallback generic-file cap; local QQ sends are additionally capped at 100 MiB." },
        maxTotalBytes: { type: "integer", minimum: 1, maximum: 209715200 },
        maxAttachments: { type: "integer", minimum: 1, maximum: 16 }
      }
    }
  }
};
var channelTypeCondition = (channelType) => ({
  required: ["type"],
  properties: {
    type: { type: "string", pattern: `^\\s*${channelType}\\s*$` }
  }
});
var channelEntry = {
  type: "object",
  additionalProperties: true,
  properties: channelCommonProperties,
  allOf: Object.keys(channelPropertiesByType).map((channelType) => ({
    if: channelTypeCondition(channelType),
    then: { properties: channelPropertiesByType[channelType] }
  }))
};
var channelEntryWithKeyFallback = (channelType) => ({
  ...channelEntry,
  allOf: [
    ...channelEntry.allOf,
    {
      if: {
        anyOf: [
          { not: { required: ["type"] } },
          { required: ["type"], properties: { type: { type: "string", pattern: "^\\s*$" } } }
        ]
      },
      then: { properties: channelPropertiesByType[channelType] }
    }
  ]
});
var APP_CONFIG_SCHEMA = {
  $id: "https://foxwarm.dev/schemas/app-config.json",
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Foxwarm application configuration",
  type: "object",
  additionalProperties: true,
  properties: {
    url: { type: "string", pattern: "^https?://", description: "Public HTTP(S) base URL used in Node setup instructions. May include a deployment path; requires restart." },
    previewDomain: {
      type: "string",
      maxLength: 189,
      pattern: "^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$",
      description: "DNS suffix for Node HTTP previews. Use a separate domain with wildcard DNS and a wildcard certificate for HTTPS. Omit to disable previews. Requires restart."
    },
    access: {
      type: "object",
      additionalProperties: false,
      properties: {
        identities: {
          type: "object",
          maxProperties: 64,
          propertyNames: { pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["token", "surfaces"],
            properties: {
              token: { type: "string", minLength: 1, maxLength: 4096, pattern: "^[A-Za-z0-9._~+/-]+={0,2}$" },
              surfaces: {
                type: "object",
                additionalProperties: false,
                minProperties: 1,
                if: { anyOf: [{ required: ["webhook"] }, { required: ["acp"] }] },
                then: { maxProperties: 1 },
                properties: {
                  webui: {
                    type: "object",
                    additionalProperties: false,
                    required: ["sessions"],
                    properties: {
                      sessions: { type: "array", minItems: 1, maxItems: 256, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 512 } }
                    }
                  },
                  mcp: { type: "object", additionalProperties: false, maxProperties: 0 },
                  acp: {
                    type: "object",
                    additionalProperties: false,
                    required: ["grantId", "agents"],
                    properties: {
                      grantId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
                      agents: { type: "array", minItems: 1, maxItems: 256, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } },
                      device: { type: "string", minLength: 1, maxLength: 80 },
                      modelSelection: { type: "boolean" },
                      usage: { type: "boolean" }
                    }
                  },
                  webhook: {
                    type: "object",
                    additionalProperties: false,
                    required: ["session", "verify"],
                    allOf: [
                      { if: { not: { properties: { verify: { const: "github" } } } }, then: { not: { required: ["events"] } } },
                      {
                        if: { required: ["action"], properties: { action: { const: "toolscript" } } },
                        then: { required: ["script"], not: { required: ["wake"] } },
                        else: { not: { required: ["script"] } }
                      }
                    ],
                    properties: {
                      session: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^*]+$" },
                      verify: {
                        oneOf: [
                          { type: "string", enum: ["github", "bearer"] },
                          {
                            type: "object",
                            additionalProperties: false,
                            required: ["header"],
                            properties: { header: { type: "string", pattern: "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$" } }
                          }
                        ]
                      },
                      events: { type: "array", minItems: 1, maxItems: 64, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,128}$" } },
                      action: { type: "string", enum: ["message", "toolscript"], default: "message" },
                      wake: { type: "boolean", default: true },
                      script: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                          code: { type: "string", minLength: 1 },
                          filePath: { type: "string", minLength: 1 },
                          node: { type: "string", minLength: 1 },
                          args: { type: "object", not: { required: ["webhook"] } },
                          timeoutSecs: { type: "number", exclusiveMinimum: 0 }
                        },
                        anyOf: [{ required: ["code"] }, { required: ["filePath"] }]
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      description: "Declare each access surface explicitly. ACP and webhook identities each require a dedicated token and cannot be combined with other surfaces. Saved identities apply while the HTTP server is running."
    },
    agentTree: {
      type: "object",
      additionalProperties: false,
      properties: {
        maxDepth: { type: "integer", minimum: 0, maximum: 2147483647, default: 16 },
        maxChildren: { type: "integer", minimum: 0, maximum: 2147483647, default: 128 }
      },
      description: "Admission limits for Agent creator trees. Roots have depth zero; children are counted directly."
    },
    nodeTree: {
      type: "object",
      additionalProperties: false,
      properties: {
        maxDepth: { type: "integer", minimum: 0, maximum: 2147483647, default: 16 },
        maxChildren: { type: "integer", minimum: 0, maximum: 2147483647, default: 256 }
      },
      description: "Admission limits for Node authorization forests. Roots have depth zero; children are counted directly."
    },
    claudeCode: {
      type: "object",
      additionalProperties: false,
      properties: {
        adapter: { type: "string", minLength: 1, default: "claude-agent-acp", description: "Trusted claude-agent-acp launcher on master. Defaults to claude-agent-acp on PATH." },
        executable: { type: "string", minLength: 1, deprecated: true, description: "No longer used. A value other than claude keeps Claude Code unavailable until the wrapper is moved to claudeCode.adapter." },
        credentialLifetimeSeconds: { type: "integer", minimum: 1, maximum: 86400, default: 3600 }
      },
      description: "Claude Code runtime: the ACP adapter launcher on master and the renewable tool credential lifetime. Model and login remain managed by Claude Code. Requires restart."
    },
    acpRuntimes: {
      type: "object",
      propertyNames: { pattern: "^[a-z][a-z0-9-]{0,31}$", not: { enum: ["foxwarm", "claude-code", "acp"] } },
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["profile"],
        properties: {
          profile: { enum: ["antigravity"], description: "Built-in ACP agent profile." },
          label: { type: "string", minLength: 1, description: "Name shown in the WebUI." },
          executable: { type: "string", minLength: 1, description: "Trusted agent launcher on master. Defaults to the profile's command on PATH." },
          credentialLifetimeSeconds: { type: "integer", minimum: 1, maximum: 86400, default: 3600 }
        }
      },
      description: "ACP agents that Sessions can select as their runtime by name. Model and sign-in remain managed by the agent. Requires restart."
    },
    nodeProviders: {
      type: "object",
      propertyNames: { pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["type", "command"],
        properties: {
          type: { const: "executable", description: "Trusted one-shot executable Node provider adapter." },
          command: { type: "string", minLength: 1, maxLength: 4096, pattern: "^\\S(?:.*\\S)?$" },
          args: { type: "array", maxItems: 64, items: { type: "string", maxLength: 4096 } },
          timeoutSeconds: { type: "integer", minimum: 1, maximum: 300, default: 90 },
          parentNode: { type: "string", pattern: "^(?:[A-Za-z0-9._:-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$" }
        }
      },
      description: "Startup-only trusted Node providers. Requires restart."
    },
    vector: {
      oneOf: [
        { const: false },
        {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            baseUrl: { type: "string", pattern: "^https?://" },
            lexicalIndex: { type: "boolean", default: false },
            hybridSearch: { type: "boolean", default: false }
          }
        }
      ],
      description: "Optional semantic vector search. Omission or false disables it; an object enables it unless enabled is false and requires an OpenAI-compatible API base URL such as http://host:port/v1. Requires restart."
    },
    sessionWorkers: {
      oneOf: [
        { type: "boolean" },
        {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            idleSeconds: { type: "integer", minimum: 1, maximum: 86400 }
          }
        }
      ],
      description: "Optional per-session process mode. Supplying an object enables it unless enabled is false. Requires restart."
    },
    dbWorkers: {
      type: "boolean",
      description: "Run the LanceDB/vector owner in a child process. Defaults to true and requires restart."
    },
    otlp: {
      type: "object",
      additionalProperties: false,
      description: "Export Foxwarm execution traces via OTLP/HTTP protobuf. Omit this setting to disable export. Changes require restart.",
      if: { not: { properties: { enabled: { const: false } }, required: ["enabled"] } },
      then: { required: ["endpoint"] },
      properties: {
        enabled: { type: "boolean", default: true },
        endpoint: { type: "string", pattern: "^https?://", description: "Full traces URL, including the collector path." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Request headers with values supplied through Foxwarm secret references." },
        captureContent: {
          type: "object",
          description: "Select the content to include in traces. Omit these settings to export metadata only.",
          additionalProperties: false,
          properties: {
            systemPrompt: { type: "boolean", default: false },
            inputMessages: { type: "boolean", default: false },
            outputMessages: { type: "boolean", default: false },
            toolDefinitions: { type: "boolean", default: false },
            toolArguments: { type: "boolean", default: false, description: "Include arguments of authorized tool calls." },
            toolResults: { type: "boolean", default: false },
            reasoning: { type: "boolean", default: false, description: "Include reasoning in the input or output messages selected above." }
          }
        }
      }
    },
    toolCallConfirmation: {
      type: "boolean",
      default: false,
      description: 'Require the model to end tool calls that can have side effects with "__confirm": true. External runtimes that reorder arguments may have every such call rejected. Takes effect on restart.'
    },
    sessionAutoTitle: {
      type: "boolean",
      default: false,
      description: "Name an unnamed Session automatically from its first message as soon as it is sent, using one short background model request. Defaults to false; new installations enable it during first-run setup. Applies when saved in the Management Center."
    },
    agentDefaultNode: {
      type: "string",
      description: "Default Node for new Sessions of Agents that have no defaultNode of their own. Placement only; it grants no access. Applies when saved in the Management Center."
    },
    vectorMaintenance: {
      oneOf: [
        { type: "boolean" },
        {
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            retentionHours: { type: "integer", minimum: 1 }
          }
        }
      ],
      description: "Automatic LanceDB maintenance. Use true/false for default retention or an object to tune retentionHours. Requires restart."
    },
    bot: {
      type: "object",
      additionalProperties: true,
      properties: {
        name: { type: "string" },
        enableWebUI: { type: "boolean" },
        enableTrigger: { type: "boolean" },
        httpPort: { type: "integer", minimum: 1, maximum: 65535 },
        httpHost: {
          type: "string",
          default: "0.0.0.0",
          description: "IP address the server listens on, such as 127.0.0.1 for this computer only. Host names are not accepted. Requires restart."
        },
        enableTUI: { type: "boolean" }
      }
    },
    llm: {
      type: "object",
      additionalProperties: true,
      properties: {
        ollamaBaseUrl: { type: "string", description: "Legacy vector endpoint root. Prefer top-level vector.baseUrl." },
        contextLimit: { ...modelDefaultProperties.contextLimit, deprecated: true, description: "Legacy fallback. Prefer defaults in models.yaml." },
        compactKeepPercent: { type: "number", exclusiveMinimum: 0, maximum: 1, default: 0.3 },
        compactThresholdPercent: { type: "number", exclusiveMinimum: 0, maximum: 1, default: 0.85 },
        memoryWarningThresholdPercent: { type: "number", exclusiveMinimum: 0, maximum: 1, default: 0.15, description: "Warn when injected Agent memory exceeds this fraction of the model context window." },
        compactBlockLevelMinTokens: { type: "integer", minimum: 1 },
        compactBlockLevelForceTokens: { type: "integer", minimum: 1 },
        compactBlockCandidateFraction: { type: "number", minimum: 0, maximum: 1 },
        compactBlockForceCompactFraction: { type: "number", minimum: 0, maximum: 1 },
        compactMessageForceCompactFraction: { type: "number", minimum: 0, maximum: 1 },
        maxOutput: { ...modelDefaultProperties.maxOutput, default: 32768, deprecated: true, description: "Legacy fallback. Prefer defaults in models.yaml." },
        providerImageOutputFormat: { ...modelDefaultProperties.providerImageOutputFormat, default: "webp", deprecated: true, description: "Legacy fallback. Prefer defaults in models.yaml." },
        openaiBaseUrl: { type: "string" },
        openaiApiKey: { type: "string" },
        anthropicBaseUrl: { type: "string" },
        anthropicApiKey: { type: "string" }
      }
    },
    paths: {
      type: "object",
      additionalProperties: true,
      properties: {
        agentsDir: { type: "string" },
        skillsDir: { type: "string" },
        mcpConfigPath: { type: "string" }
      }
    },
    channels: {
      type: "object",
      patternProperties: Object.fromEntries(
        Object.keys(channelPropertiesByType).map((channelType) => [
          `^${channelType}$`,
          channelEntryWithKeyFallback(channelType)
        ])
      ),
      additionalProperties: channelEntry
    },
    asrService: {
      type: "object",
      additionalProperties: true,
      properties: {
        enabled: { type: "boolean" },
        url: { type: "string" },
        key: { type: "string" }
      }
    }
  }
};

// src/configSchemas.ts
var FOXWARM_YAML_CONTRIBUTOR = "foxwarm-config";
var FOXWARM_MODELS_SCHEMA_URI = "foxwarm-config://schemas/models";
var FOXWARM_APP_SCHEMA_URI = "foxwarm-config://schemas/app";
function getFoxwarmConfigSchemaUri(resource, files) {
  try {
    const uri = vscode2.Uri.parse(resource);
    if (isExactWorkspaceRoot(uri, files.models)) return FOXWARM_MODELS_SCHEMA_URI;
    if (isExactWorkspaceRoot(uri, files.app)) return FOXWARM_APP_SCHEMA_URI;
    return void 0;
  } catch {
    return void 0;
  }
}
function getFoxwarmConfigSchemaContent(uri) {
  if (uri === FOXWARM_MODELS_SCHEMA_URI) return JSON.stringify(MODELS_CONFIG_SCHEMA);
  if (uri === FOXWARM_APP_SCHEMA_URI) return JSON.stringify(APP_CONFIG_SCHEMA);
  throw new Error(`Unknown Foxwarm config schema URI: ${uri}`);
}
async function registerFoxwarmConfigSchemas(files, extensions2 = vscode2.extensions) {
  const yamlExtension = extensions2?.getExtension("redhat.vscode-yaml");
  if (!yamlExtension) {
    console.info("Foxwarm config schema support is unavailable because redhat.vscode-yaml is not installed.");
    return false;
  }
  const api = await yamlExtension.activate();
  if (!api || typeof api.registerContributor !== "function") {
    console.info("Foxwarm config schema support is unavailable because redhat.vscode-yaml did not expose its contributor API.");
    return false;
  }
  const registered = api.registerContributor(
    FOXWARM_YAML_CONTRIBUTOR,
    ((resource) => getFoxwarmConfigSchemaUri(resource, files)),
    getFoxwarmConfigSchemaContent
  );
  if (!registered) console.info("Foxwarm config schema contributor was already registered.");
  return registered;
}

// src/extension.ts
function currentOwner() {
  const workspaceFile = vscode3.workspace.workspaceFile;
  if (workspaceFile?.scheme === "foxwarm") {
    const document = codeWorkspaceDocumentName(workspaceFile);
    if (document === AGENT_FILES_DOCUMENT) return { agentFiles: true };
    const nodeId = codeWorkspaceNode(document ?? parseFoxwarmUri(workspaceFile).realPath);
    if (nodeId) return { nodeId };
  }
  const folder = vscode3.workspace.workspaceFolders?.[0];
  if (!folder) {
    return { nodeId: "master" };
  }
  try {
    return fileTarget(folder.uri);
  } catch {
    return { nodeId: "master" };
  }
}
function getCurrentPath() {
  const folder = vscode3.workspace.workspaceFolders?.[0];
  if (!folder) {
    return "/";
  }
  try {
    return fileTarget(folder.uri).realPath;
  } catch {
    return "/";
  }
}
async function loadedWorkspaceFolders() {
  const workspaceFile = vscode3.workspace.workspaceFile;
  if (vscode3.workspace.workspaceFolders?.length || !workspaceFile) return vscode3.workspace.workspaceFolders ?? [];
  const content = new TextDecoder().decode(await vscode3.workspace.fs.readFile(workspaceFile));
  try {
    if (JSON.parse(content).folders?.length === 0) return [];
  } catch {
  }
  const deadline = Date.now() + 15e3;
  while (Date.now() < deadline) {
    if (vscode3.workspace.workspaceFolders?.length) return vscode3.workspace.workspaceFolders;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Code workspace folders did not finish loading.");
}
function containsPath(root, path) {
  return path === root || path.startsWith(root.replace(/\/$/, "") + "/");
}
async function addFoxwarmFolder(request, name) {
  const normalized = normalizeFoxwarmOpenRequest(request);
  if (normalized.kind !== "addFolder") throw new Error("Expected an addFolder request.");
  const uri = vscode3.Uri.parse(codeFileUri(normalized));
  const folders = await loadedWorkspaceFolders();
  const targetOf = (folder) => {
    try {
      return fileTarget(folder.uri);
    } catch {
      return void 0;
    }
  };
  const covering = folders.find((folder) => {
    const target = targetOf(folder);
    return target && codeWorkspaceKey(target) === codeWorkspaceKey(normalized) && containsPath(target.realPath, normalized.path);
  });
  const relabel = covering && name && targetOf(covering)?.realPath === normalized.path && covering.name !== name;
  if (covering && !relabel) {
    await revealWorkspaceRoot(uri);
    return { status: "existing", uri: uri.toString(true) };
  }
  const retained = folders.filter((folder) => {
    const target = targetOf(folder);
    return !target || codeWorkspaceKey(target) !== codeWorkspaceKey(normalized) || !containsPath(normalized.path, target.realPath);
  }).map((folder) => ({ uri: folder.uri, name: folder.name }));
  const insertAt = folders.findIndex((folder) => !retained.some((item) => item.uri === folder.uri));
  retained.splice(insertAt < 0 ? retained.length : insertAt, 0, { uri, name: name || normalized.path.split("/").filter(Boolean).pop() || (normalized.agentFiles ? "agents" : "/") });
  let listener;
  let timer;
  const changed = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      listener?.dispose();
      reject(new Error(`Timed out while adding ${normalized.path} to the current workspace.`));
    }, 15e3);
    listener = vscode3.workspace.onDidChangeWorkspaceFolders(() => {
      if (!vscode3.workspace.workspaceFolders?.some((folder) => folder.uri.toString(true) === uri.toString(true))) return;
      clearTimeout(timer);
      listener?.dispose();
      resolve();
    });
  });
  if (!vscode3.workspace.updateWorkspaceFolders(0, folders.length, ...retained)) {
    clearTimeout(timer);
    listener?.dispose();
    throw new Error(`Could not update ${name || normalized.path} in the current workspace.`);
  }
  await changed;
  await revealWorkspaceRoot(uri);
  return { status: covering ? "existing" : "added", uri: uri.toString(true) };
}
async function revealWorkspaceRoot(uri) {
  await vscode3.commands.executeCommand("revealInExplorer", uri);
}
async function openManagedWorkspaceRoot(kind, provider) {
  await loadedWorkspaceFolders();
  const roots = await provider.getWorkspaceRoots();
  if (!roots) throw new Error("This Foxwarm deployment has no app or data folder.");
  const target = roots[kind];
  const uri = vscode3.Uri.parse(buildFoxwarmNodeUriString(target.nodeId, target.path));
  const stat = await vscode3.workspace.fs.stat(uri);
  if ((stat.type & vscode3.FileType.Directory) === 0) {
    throw new Error(`${target.name} is not a directory: ${target.path}`);
  }
  if (currentOwner().nodeId !== "master") {
    await vscode3.commands.executeCommand("foxwarm.routeCodeRequest", { kind: "openManagedRoot", nodeId: "master", path: target.path, root: kind });
    return { status: "added", uri: uri.toString(true) };
  }
  return addFoxwarmFolder({ kind: "addFolder", nodeId: "master", path: target.path }, target.name);
}
async function openFoxwarmFolder() {
  const owner = currentOwner();
  const value = await vscode3.window.showInputBox({
    title: "Open Foxwarm Folder",
    prompt: owner.agentFiles ? void 0 : "Absolute path on the current Foxwarm node.",
    value: getCurrentPath(),
    validateInput: (input) => input.startsWith("/") ? void 0 : "Use an absolute path, for example /app."
  });
  if (!value) {
    return;
  }
  if (isWorkSession()) {
    await vscode3.commands.executeCommand("vscode.openFolder", vscode3.Uri.parse(codeFileUri({ ...owner, path: value })), false);
    return;
  }
  await addFoxwarmFolder({ kind: "addFolder", ...owner, path: value });
}
async function addExplorerFolderToWorkspace(uri) {
  const target = fileTarget(uri);
  const stat = await vscode3.workspace.fs.stat(uri);
  if ((stat.type & vscode3.FileType.Directory) === 0) throw new Error(`${target.realPath} is not a directory.`);
  await addFoxwarmFolder({ kind: "addFolder", ...target, path: target.realPath });
}
async function openInViewer(uri) {
  const file = uri ?? vscode3.window.activeTextEditor?.document.uri;
  if (!file) return;
  const target = fileTarget(file);
  const shown = await vscode3.commands.executeCommand("foxwarm.routeCodeRequest", { kind: "openInViewer", nodeId: "agentFiles" in target && target.agentFiles ? AGENT_FILES_WORKSPACE : target.nodeId, path: target.realPath });
  if (!shown) void vscode3.window.showInformationMessage("Open Code inside Foxwarm to use the viewer.");
}
async function revealFoxwarmDirectory(request) {
  const uri = vscode3.Uri.parse(codeFileUri(request));
  const covered = (await loadedWorkspaceFolders()).some((folder) => {
    try {
      const root = fileTarget(folder.uri);
      return codeWorkspaceKey(root) === codeWorkspaceKey(request) && containsPath(root.realPath, request.path);
    } catch {
      return false;
    }
  });
  if (!covered) {
    const path = request.cwd && containsPath(request.cwd, request.path) ? request.cwd : request.path;
    await addFoxwarmFolder({ ...request, kind: "addFolder", path });
  }
  await revealWorkspaceRoot(uri);
  return { status: "revealed", uri: uri.toString(true) };
}
async function openFoxwarmFile(request, provider) {
  const normalized = normalizeFoxwarmOpenRequest(request);
  if (normalized.kind !== "openFile") throw new Error("Expected an openFile request.");
  const uri = vscode3.Uri.parse(codeFileUri(normalized));
  const stat = await vscode3.workspace.fs.stat(uri);
  if ((stat.type & vscode3.FileType.Directory) !== 0) return revealFoxwarmDirectory(normalized);
  const covered = vscode3.workspace.workspaceFolders?.some((folder) => {
    try {
      const root = fileTarget(folder.uri);
      return codeWorkspaceKey(root) === codeWorkspaceKey(normalized) && containsPath(root.realPath, normalized.path);
    } catch {
      return false;
    }
  });
  if (!covered) {
    const path = normalized.cwd && containsPath(normalized.cwd, normalized.path) ? normalized.cwd : normalized.path.slice(0, normalized.path.lastIndexOf("/")) || "/";
    await addFoxwarmFolder({ ...normalized, kind: "addFolder", path });
  }
  const existing = vscode3.workspace.textDocuments.find((document2) => document2.uri.toString(true) === uri.toString(true));
  if (!existing?.isDirty) provider.notifyExternalChange(uri);
  const document = existing ?? await vscode3.workspace.openTextDocument(uri);
  let selection;
  if (normalized.startLine !== void 0) {
    if (normalized.startLine > document.lineCount) {
      throw new Error(`Line ${normalized.startLine} is beyond the end of ${normalized.path}.`);
    }
    if (normalized.startColumn !== void 0) {
      const line = document.lineAt(normalized.startLine - 1);
      const position = new vscode3.Position(normalized.startLine - 1, Math.min(normalized.startColumn - 1, line.text.length));
      selection = new vscode3.Range(position, position);
    } else {
      const endLine = Math.min(normalized.endLine ?? normalized.startLine, document.lineCount);
      selection = new vscode3.Range(
        new vscode3.Position(normalized.startLine - 1, 0),
        document.lineAt(endLine - 1).range.end
      );
    }
  }
  if (!isWorkSession()) await vscode3.commands.executeCommand("foxwarm-webui.waitForEditorRestore");
  await vscode3.window.showTextDocument(document, { preview: true, selection });
  await revealWorkspaceRoot(uri);
  if (existing?.isDirty) {
    void vscode3.window.showWarningMessage(`${normalized.path} has unsaved Code changes; the external file was not reloaded.`);
  }
  return { status: "opened", uri: uri.toString(true) };
}
async function handleOpenRequest(request, provider) {
  const normalized = normalizeFoxwarmOpenRequest(request);
  if (normalized.kind === "addFolder") {
    return addFoxwarmFolder(normalized);
  }
  return openFoxwarmFile(normalized, provider);
}
async function activate(context) {
  const work2 = await bindWorkSession(vscode3.commands);
  const provider = FoxwarmFileSystemProvider.fromExtensionContext(context);
  context.subscriptions.push(
    vscode3.workspace.registerFileSystemProvider("foxwarm", provider, {
      isCaseSensitive: true,
      isReadonly: false
    }),
    vscode3.commands.registerCommand("foxwarm-fs.openFolder", openFoxwarmFolder),
    vscode3.commands.registerCommand("foxwarm-fs.openAppFolder", () => openManagedWorkspaceRoot("app", provider)),
    vscode3.commands.registerCommand("foxwarm-fs.openDataFolder", () => openManagedWorkspaceRoot("data", provider)),
    vscode3.commands.registerCommand("foxwarm-fs.addFolderToWorkspace", addExplorerFolderToWorkspace),
    vscode3.commands.registerCommand("foxwarm-fs.openInViewer", openInViewer),
    vscode3.commands.registerCommand("foxwarm-fs.handleOpenRequest", (request) => handleOpenRequest(request, provider))
  );
  if (work2) {
    await vscode3.commands.executeCommand("setContext", "foxwarm-fs.noManagedRoots", true);
    return;
  }
  await vscode3.commands.executeCommand("setContext", "foxwarm-fs.viewer", true);
  void provider.getWorkspaceRoots().then((roots) => {
    if (!roots) void vscode3.commands.executeCommand("setContext", "foxwarm-fs.noManagedRoots", true);
  }).catch(() => void 0);
  void provider.getConfigFiles().then((files) => files && registerFoxwarmConfigSchemas(files)).catch((error) => console.warn(`Foxwarm config schema support could not start: ${error instanceof Error ? error.message : String(error)}`));
  console.log("Foxwarm filesystem provider registered for foxwarm://node+<nodeId>/<absolute-path>.");
}
function deactivate() {
}
//# sourceMappingURL=extension.js.map
