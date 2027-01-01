# Executable Node Provider Protocol

A trusted external executable can expose execution environments without installing the authenticated Foxwarm CLI Node runtime. Core derives canonical file tools and manages command waiting, background tracking, output and completion delivery. A provider supplies filesystem primitives, optional process start/poll primitives and optional lifecycle operations. Node is the execution identity; provider identity is routing metadata, not a caller principal or a sandbox guarantee.

The independent [Linux SSH reference provider](../skills/node-setup/examples/linux-ssh/README.md) uses this exact protocol. Core has no SSH backend, dependency or SSH-specific tool.

## Startup configuration

```yaml
nodeProviders:
  provider-id:
    type: executable
    command: /path/to/provider
    args: [fixed, trusted, arguments]
    timeoutSeconds: 90
```

The provider ID uses 1–64 ASCII letters, digits, dots, underscores or hyphens. Adapter-local Node IDs use `[A-Za-z0-9][A-Za-z0-9._:-]*`, at most 128 characters, and cannot equal `master` in any letter case. Core exposes them as `provider-id/local-id` (at most 193 characters). Local IDs need be unique only inside their Provider. Core qualifies descriptor/lifecycle identity fields and removes the namespace before invoking the executable; all protocol examples below intentionally use local IDs. Native `master` and authenticated CLI IDs/protocols are unchanged.

Commands and fixed arguments are administrator configuration. Core uses `shell:false`, never interpolates model commands into the launcher command line and passes only its small existing allowlisted child environment. Providers own their connection configuration and credentials. Configuration is loaded at startup, not hot-reloaded.

## Transport

The single current protocol identifier is `foxwarm-node-provider`. There is no protocol-version field, negotiation, legacy exec adapter or fallback.

Each filesystem, exec, lifecycle and discovery request launches a new process. Core writes one JSON request to stdin and closes stdin. The provider writes exactly one JSON response to stdout and exits. Diagnostics belong on stderr. Code, Terminal, port tunnels and browser calls use the separate, optional [service channel](#optional-service-channel) below. Echo these four identity fields exactly:

```json
{
  "protocol": "foxwarm-node-provider",
  "providerId": "provider-id",
  "requestId": "generated-request-id",
  "operation": "list"
}
```

Operations with inputs add `request`. Success adds `"ok": true, "result": ...`; failure adds `"ok": false, "error": { "code": "SafeCode", "message": "Safe message", "retryable": false }`. Result and error are mutually exclusive. Error text must be safe for the caller: do not include credentials, private launcher arguments or raw transport diagnostics.

Operations are `describe`, `list`, `filesystem`, `exec-start`, `exec-poll`, optional `exec-stop`, declared `create`, `ensure`, `inspect`, `destroy` lifecycle actions, optional [port publishing](#optional-port-publishing), the hosted operator’s [`retire-tenant`](#per-tenant-providers), and `connect`, which opens the optional service channel instead of answering one request. A response identity mismatch or malformed response fails the call; Core does not try another protocol. Tenant-initiated effects are not replayed.

## Describe

`describe` has no request payload and returns structured provider metadata:

```json
{
  "label": "Example environments",
  "description": "Execution environments managed by this adapter.",
  "lifecycle": ["create", "ensure", "inspect", "destroy"],
  "createParameters": {
    "type": "object",
    "properties": { "size": { "type": "string", "enum": ["small", "large"] } },
    "required": ["size"]
  },
  "ensureParameters": { "type": "object" },
  "lifecycleDescription": "Describe concrete resource effects here.",
  "dataRetention": "Describe retained or removed data here."
}
```

`label`, `description` and `lifecycle` are required. The other fields are optional. Lifecycle can be empty: accessing an existing machine does not imply creating or destroying it. Parameter schemas are bounded plain JSON for discovery; the adapter performs final business-parameter validation. Core does not implement another schema-validation engine. Successful descriptions are cached for the configured process lifetime.

Agents use qualified IDs in Node selection, file/exec tools and Node lifecycle requests, for example `node({action:"select",nodeId:"provider-id/example-node"})`. A supplied create/ensure Node ID must also have that Provider prefix; the adapter receives only `example-node`. Provider-defined `details` remain opaque.

Agents use `node({action:"inspect",providerId:"provider-id"})` to discover the description, supported operations and parameters. `providerId` and `nodeId` are mutually exclusive for inspection. Programmatic `node({action:"list"})` returns structured `nodes`, `providers` and `currentNode` beside readable `output`.

### Per-tenant Providers

An optional boolean `createTimeZone` in the `describe` result opts a hosted per-tenant driver into a creation default. With `true`, Core adds the tenant's current IANA name to `request.context` for `create` and `ensure`, for example `{"agent":"main","timeZone":"Asia/Shanghai"}`. Apply it once, only when provisioning a new environment. Ensuring an existing environment leaves its time zone unchanged. A later tenant setting change affects future creations. File deployments, legacy drivers, omitted or false capabilities, and all other operations receive no time zone. The field belongs to Core; the driver's `parameters` schema is unchanged. Upgrade readers of the closed `describe` schema before advertising the capability.

An extended driver returns `"tenancy": "per-tenant"` in `describe`. The deployment entry declares the same `tenancy: per-tenant`. On a hosted replica, Core passes `tenantId` (a JSON integer, for example `"tenantId": 42`) at the top level of every envelope for that driver, including the initial `describe` and service `connect`. The driver must echo the same JSON integer on successes and errors. The identity is the immutable `tenants.tenant_id`; it is never reused. A tenant recreated under the same slug has a different ID. The slug is for display and logging only and is not sent on the wire. A missing or different echo fails the response. On a persistent service connection, the successful `connect` handshake binds the stream to one tenant for its entire lifetime. The subsequent `node_service_*` frames are unchanged; connections are never pooled or reused across tenants. The `request.nodeId` and all descriptor IDs stay local to that Provider.

A tenant-aware driver must namespace Nodes, files, exec references, processes and service resources by the immutable `tenantId` in the envelope. `list` must include only that tenant's Nodes. Enforce isolation and resource accounting at the driver boundary on every operation, including list, lifecycle and service access. Core can account for starts it is dispatching and executions it still tracks; the driver must also account for processes that outlive a lost start receipt or their Session. Never accept the tenant from the operation's parameters. Ordinary file-mode requests keep the original envelopes. An operator-profile runtime may use a legacy driver without a tenant field; a hosted-profile runtime requires both the extension and a grant.

A hosted per-tenant `describe` is read-only: it must not allocate tenant resources. In addition to `tenancy`, its **result** must include `resourceNamespace`, a stable, non-secret identity for the backing store assigned to this installation (1–128 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._:-]*`). Provision the identity with the store. Preserve it when the executable or connection details change but the resources stay put. A new store must have a new identity, including when installed at the same path. Tenant integers are unique within one Foxwarm database: installations sharing a physical backend must have separate resource namespaces **and separate resources**, even for the same numeric tenant. Never give a copied store containing a different installation's resources the original identity.

Core records `(tenantId, providerId, resourceNamespace)` before exposing the driver. After `describe`, every scoped request, including `connect`, carries the pinned `resourceNamespace` at the top level. Echo it exactly on successes and errors. Compare it to the destination actually in use **before** reading or changing resources; refuse a mismatch. A bound stream must continue to address the same destination or close. File-mode and unscoped requests do not send this field.

During tenant deletion, the operator uses the same configured executable and a fresh `describe`. If its destination matches a recorded obligation, the operator sends `operation: "retire-tenant"` with the pinned `tenantId` and `resourceNamespace` and no `request` body. This is an operator operation: never advertise it in `lifecycle`. Fence new and already-dispatched work for that tenant so no stale request or service can recreate resources. Stop its processes and services, release its Nodes and remove its files, including resources from lost receipts and previously destroyed Nodes. Preserve other tenants and installations. Return `"ok": true, "result": {"retired": true}` with the matching identity fields only when retirement is complete. An empty or already-retired scope must also succeed and remain fenced. Concurrent and repeated requests, including after a lost reply, must be safe. The driver may retain a retirement marker outside the tenant's resources to enforce that boundary. Return an error when completion is unconfirmed; the operator retains the obligation and retries.

## List

`list` returns `{ "nodes": [...] }`. Each descriptor has:

```json
{
  "id": "example-node",
  "label": "Example Node",
  "kind": "remote",
  "type": "provider-defined-type",
  "availability": "ready",
  "defaultCwd": "provider-defined://root",
  "filesystem": "read-write",
  "exec": true,
  "execEnv": true,
  "execStop": true,
  "services": { "vscode-fs": 1, "vscode-git": 2, "vscode-pty": 1 }
}
```

`label`, `kind`, `defaultCwd`, `exec`, `execEnv`, `execStop` and `services` are optional. `execEnv:true` requires `exec:true` and declares that `exec-start` accepts [`env`](#start). `execStop:true` requires `exec:true` and declares that the Node implements [`exec-stop`](#stop). `services` declares the fixed Node services the Node can serve over the [service channel](#optional-service-channel), including Code, Terminal, `port-tunnel` and [browser](#browser-tools). A Provider that omits it keeps today's behavior; no version or negotiation field is added. Names Core does not know are ignored; a malformed shape or a version that is not a positive integer rejects the inventory. Kind is `remote` (the default) or `sandbox`; the latter is provider metadata, not an isolation guarantee. Availability is `ready`, `offline`, `unavailable` or `error`.

Core decides what to send from its latest `list`, which can be up to five seconds old. When a Node's declaration changes outside Core, ordinary file and `exec-start` requests may still arrive for that long under the earlier declaration. The Provider must itself refuse every operation it does not allow. Before sending `env` or `exec-stop`, Core lists again for that request.

`filesystem:"read"` derives canonical `read`. `filesystem:"read-write"` also derives `write`, `edit` and `apply_patch`. `exec:true` derives canonical `exec`. Every executable-provider Node exposes at least a read filesystem: exec logs must be readable in the same Node namespace. Providers do not supply model tool schemas, tool formatting or patch semantics. Unsupported capabilities never fall back to Main.

`defaultCwd` is an exact nonempty target-namespace value. Core does not trim or host-resolve it. Relative file paths use the captured cwd for that same target, or the adapter's default. Selecting a Node does not grant isolation or reserve the environment; existing selection/cwd behavior is unchanged.

## Filesystem

The `filesystem` request is one byte-oriented primitive:

```json
{
  "nodeId": "example-node",
  "operation": "read",
  "path": "provider-defined://file",
  "offset": 0,
  "count": 65536,
  "context": { "cwd": "provider-defined://cwd" }
}
```

`context` can be empty. It is a captured target cwd, not a mutable Session. Session identity, Agent metadata, callbacks, programmatic flags and completion addresses are not sent in file or process primitive payloads. Core retains caller authority.

| Operation | Additional fields | Successful result |
|---|---|---|
| `parent` | `path` | `{ "path": "target-native parent" }` |
| `stat` | `path` | `{ "kind": "file|directory|symlink|other", "size": 0, "modifiedAtMs": 0 }` |
| `read` | `path`, nonnegative safe integer `offset`, `count` | `{ "dataBase64": "..." }` |
| `readdir` | `path` | array of stat objects plus exact `name` |
| `write` | `path`, `contentBase64`, `flag:"w"|"wx"|"a"` | any JSON result, normally `null` |
| `mkdir` | `path` | any JSON result, normally `null` |
| `remove` | `path` | any JSON result, normally `null` |

Size, offsets and counts are bytes. Read fills the requested range up to EOF and returns canonical base64 for at most `count` bytes. An incomplete log snapshot is reported unavailable rather than presented as complete retained content. Write uses binary bytes: `w` replaces the entire content, `wx` creates exclusively and fails when the destination exists, and `a` appends the supplied bytes (creating a missing file). `mkdir` creates parents recursively. Errors use filesystem codes such as `ENOENT`, `EACCES`, `ENOTDIR` and `EEXIST`; only `ENOENT` means missing. Do not translate permission or transport failures into missing files.

Core also composes `copy_between_nodes` and file-delivery preparation from these primitives. Transfer reads and writes use at most 1 MiB of file bytes per primitive request; Main streams the content with bounded memory and can copy files larger than a single request envelope. The first write uses `w` or `wx`; subsequent writes use `a`. Empty files still create one empty initial write. A later failure or cancellation leaves the written prefix, with no automatic replay, rollback or successful receipt. Relative primitive-transfer paths use the environment default directory, not a Session cwd. Main and authenticated CLI Nodes publish completed files using their native temporary-file semantics.

Core composes bounded reads, directory and image presentation, parent diagnostics, exact replacement and add/update/delete patch sequencing. Existing partial-effect semantics are unchanged. Target home expansion, path separators, URI interpretation, symlinks and restrictions belong to the adapter. Core does not resolve target paths through Main's filesystem. Reserved native Agent path variables are rejected when no actual target Agent directory mapping exists.

Tool authorization applies to the original model call and exact target Node, not to additional fake model calls for each primitive. Existing master-only resolved-path policy is not a remote filesystem jail; adapters enforce their configured directory boundaries. The SSH reference uses the SSH account's real permissions and does not provide a jail.

## Process primitives

### Start

`exec-start` receives only:

```json
{ "nodeId": "example-node", "command": "printf hello", "cwd": "provider-defined://cwd" }
```

`cwd` is optional. Pass the command unchanged to the target's command interpreter.

A Node that declares `execEnv:true` may also receive `env`, an object mapping environment variable names to text values:

```json
{ "nodeId": "example-node", "command": "deploy", "env": { "API_TOKEN": "value" } }
```

These are stored secrets a caller passed to this command. Set them only in the command's process environment, over any inherited value of the same name. Do not write them to the command script, execution records, logs or any other file, and do not put them in a process argument. Core sends `env` only to Nodes that declare `execEnv`, so an adapter without it never receives the field.

Return after submitting the execution, not after waiting for the command:

```json
{
  "ref": "opaque-persistable-execution-reference",
  "outputPath": "provider-defined://logs/this-execution",
  "cwd": "provider-defined://actual-initial-cwd",
  "startedAt": "2026-01-01T12:00:00Z",
  "pid": 1234
}
```

`ref`, `outputPath` and actual initial `cwd` are required. `startedAt` and `pid` are optional and must represent actual facts. Ref identifies this execution across adapter exits and Core restarts; a reusable PID alone is insufficient. Ref is persisted privately and is not a model-visible exec ID. New Core execution records store the qualified Node ID. Recovery of older provider records accepts their local Node ID only beside the already-persisted exact Provider ID; it does not add an ordinary routing alias, rewrite history, or restart the command. Existing provider selections and exact policy rules are not automatically migrated.

The command must survive the adapter request's process exit. Do not retain inherited stdin/stdout/stderr that would prevent the one-shot launcher from closing. Logs contain raw merged command output, append without rewriting published prefixes and are readable through the Node's own filesystem primitives. Do not return a Main-host cache path as a remote log path.

### Poll

`exec-poll` receives `{ "nodeId": "example-node", "ref": "..." }`. Return one of:

```json
{ "state": "running", "cwd": "provider-defined://known-live-cwd" }
```

```json
{ "state": "finished", "exitCode": 7, "finishedAt": "2026-01-01T12:00:01Z", "durationMs": 1000, "cwd": "provider-defined://final-cwd" }
```

```json
{ "state": "lost", "reason": "The original environment or execution records no longer exist." }
```

Running cwd is optional. Finished `exitCode` is required and is a real integer or `null` when unknown; finish timestamp, duration, cwd and safe `error` are optional. Missing records must not mean exit code zero. A transient query failure is an error response, not finished or lost.

### Stop

`exec-stop` is optional. Core sends it only to a Node whose current descriptor declares `execStop:true`, when the Session that owns a tracked background command asks to stop it; other Nodes are reported as unable to stop commands. It receives `{ "nodeId": "example-node", "ref": "...", "graceMs": 5000 }`. Ask the command to terminate (on POSIX targets, send `SIGTERM` to the command's process group), wait up to `graceMs`, then end it forcibly (`SIGKILL` to the group) if it is still running. Return one of:

```json
{ "state": "stopped" }
```

`stopped` means it ended within the grace period, `killed` that it had to be ended forcibly, `finished` that it had already finished before anything was signalled, and `lost` that the execution records no longer exist. Keep supervising the command as usual: its real status, typically `143` or `137`, is reported through `exec-poll`, and Core delivers its completion once, stating that a stop was requested. The reference identifies the execution, so never signal a process that merely reuses a recorded PID. An error response or an unusable answer is reported to the caller as an unknown outcome; Core never repeats a stop request.

### Core-owned behavior

Core uses the existing `PersistentExecManager`, same registry and existing 24-hour background-notification tracking lifetime. Native records without a provider reference remain native; authenticated CLI protocols and persisted native jobs are unchanged. Core allocates public exec IDs, waits within the requested foreground budget, reads bounded log samples, retains at most 1 MiB of programmatic raw content, delivers completion to the original exact owner and removes tracking only after acknowledged delivery or expiration.

Stop releases foreground waiting without killing the command. Stop during start waits for the bounded start receipt or hard deadline; it does not abort the launcher as a substitute for cancelling a remote command. An uncertain start is reported as unknown and must never be automatically repeated. Ending a command is a separate, explicit [stop](#stop) request.

Foreground output observation is also bounded and read-only. Completed commands use the remaining requested foreground budget; after normal background timeout, one shared 500 ms snapshot window preserves fast partial capture. Stop or hard cancellation ends these reads promptly, and display/programmatic formatting does not restart them after cancellation. Unavailable output is reported explicitly; the foreground signal is never retained in job state or restart resolution.

Poll requests use at most `min(configured timeout, 5 seconds)`. Foreground and reconciliation share one in-flight status query per execution. Slow queries cannot extend the foreground deadline or delay other completion delivery; transient failures retain tracking. Restart queries the same configured provider and persisted ref without invoking start again. Missing provider configuration does not transfer the execution to another provider. Lost state reports an unknown exit. A real finished status remains real even when reading output fails; output loss is reported separately.

Adapters keep status and output available for normal tracking and describe their retention policy. Core does not promise indefinite remote storage. Start submission and registry persistence retain the existing crash uncertainty window; no transaction, rollback or exactly-once promise is added.

Known cwd updates apply only to the exact Session owner while it still selects the execution Node, including deferred parallel-exec replay. Unknown cwd is not guessed. Native PIDs/process trees are retained; providers without these facts do not get invented host PIDs or process trees.

## Optional lifecycle

Lifecycle requests retain the authorized Main control-plane envelope:

```json
{
  "sourceSessionId": "exact-source-session",
  "nodeId": "optional-for-create-or-ensure",
  "parameters": { "providerDefined": "plain JSON" },
  "context": { "agent": "exact-source-agent" }
}
```

Create/ensure route by configured provider ID; inspect/destroy resolve the exact existing Node. Create/ensure/inspect return `node` using the list descriptor shape; destroy returns exact `nodeId`. Optional fields are `effect`, `dataRetention` and bounded plain-JSON `details`. Declare supported actions in `describe.lifecycle`; unsupported actions fail explicitly.

### Dynamic parents

`nodeProviders.<id>.parentNode` remains the startup-only administrator default. On file installations, a driver that advertises `"dynamicParent": true` in `describe` can also accept a caller-specified `parentNode` on create/ensure with an explicit `nodeId`. Both must be qualified IDs belonging to that driver. Main authorizes the parent and checks tree limits before creating a new identity. Existing ensure authorizes the identity and refuses to move it. The driver receives a local `request.nodeId` and `request.context.parentNode` containing the **qualified** ID, for example `{"agent":"lead","parentNode":"pool/team"}`. Main repeats the stored dynamic parent on ensure even when the caller omits it. Static and root calls retain their old envelope. `parameters` never assigns ancestry; `list` and lifecycle descriptors cannot supply it either.

Main records an explicit edge before dispatch. A lost receipt or restart leaves it reserved until a successful inventory confirms the identity or its absence. Refresh the list after uncertain effects; inspect and use ensure or destroy as appropriate. Core never replays the effect. Drivers opting in must serialize list with provisioning and removal, and return a complete inventory including stopped Nodes. Once a list reports absence, an earlier request must not materialize that identity later. Report an error for an uncertain inventory. Persist resource charges with the environment and release them on actual removal, independently of Main receiving the receipt. A stopped Node retains its charge. Keep the Provider ID and its resource namespace stable.

Upgrade Main first: older readers reject unknown `describe` fields and an older Main can replace stored dynamic edges with the configured default on startup, changing inherited access. Before downgrade, destroy dynamic trees with the current Main and switch to a compatible driver, or restore a coordinated pre-upgrade registry and environment snapshot. Do not run an older Main against live dynamic data. Hosted creation with explicit parents and hosted cascade are disabled.

CreatedBy-bearing internal callers must give an explicit `ensure.nodeId`; Core then authorizes the existing identity or requested/configured parent for a fresh one before effects. Top-level callers retain optional IDs. Omitted-ID ensure cannot establish a Node-subtree target before the provider runs; non-subtree policy still applies. Core does not infer identity from opaque options. Existing returned identities keep their stored parent, and create cannot return an existing identity as fresh. A single destroy is refused while a Node has descendants. `destroy` with `cascade:true` on a file installation executes a same-Provider cascade as individual leaf-first destroy calls after complete permission preflight; native credential cascade does not destroy provider resources.

Core checks global identity, retains Main-owned mutation ordering, requires exact destroy confirmation, and does not infer deletion, erasure, isolation or lease guarantees. Create/ensure do not select the Node, create an Agent or assign work. Destroy does not acquire a new busy-exec restriction or implicitly kill commands: subsequent polls report the provider's actual finished/lost behavior.

## Optional port publishing

`"portPublishing": true` in `describe` enables three one-shot operations on hosted Providers. The optional field must be boolean. Upgrade all readers of the closed description schema before advertising it. The usual [per-tenant identity and destination](#per-tenant-providers) checks apply on every request and response, including errors. Use the exact Provider ID, tenant and local Node ID as the ownership boundary.

| Operation | `request` | `result` |
|---|---|---|
| `port-publish` | `{"nodeId":"game","protocol":"udp","port":7777,"limit":2}` | `{"protocol":"udp","port":7777,"publicHost":"ports.example.org","publicPort":43812}` |
| `port-list` | `{"nodeId":"game"}` | `{"ports":[{"protocol":"udp","port":7777,"publicHost":"ports.example.org","publicPort":43812}],"total":1}` |
| `port-unpublish` | `{"nodeId":"game","protocol":"udp","port":7777}` | `{"removed":true}` |

`protocol` is `tcp` or `udp`; both port numbers are integers from 1 to 65535. The Provider chooses an available external port and supplies its configured DNS hostname (up to 253 characters). Publishing the same protocol and internal port again returns the existing mapping. TCP and UDP of one internal port share one public number: publishing the second protocol, in either order, returns the number the first one holds, and the driver must not give that number's other protocol to another Node or internal port. Each protocol is still published, listed, unpublished and counted on its own. Mappings created before this rule may keep two different numbers. A publish result may include `warning` (one line, 1–1024 characters), for example if the service isn't listening on `0.0.0.0` yet. Public forwarding carries raw traffic without WebUI authentication. Use private HTTP previews for web pages.

List returns only that Node's mappings and the total number of published mappings across **all** Nodes of this tenant on this Provider. TCP and UDP count separately. Only Core supplies `limit`, the current grant ceiling; an ungranted operator has no such field. Core checks the inventory before publishing. The driver must also enforce the supplied ceiling atomically with allocation, even across concurrent requests and lost replies. Never truncate the inventory. The usual 256 KiB metadata response bound applies.

The Provider owns the durable mappings. Keep the same public address through Node, driver and Core restarts and runtime moves, reconnect forwarding to the Node's current network address, and keep a Node with published ports out of idle shutdown. Listing and unpublishing must work without starting a service. Unpublishing an absent mapping returns `removed: false`. Release mappings on Node destruction and tenant retirement before another Node can inherit an address. Core never replays these operations or forwards packets itself.

## Optional service channel

Code (file browser, editor, source control) and Terminal use three fixed administrator services: `vscode-fs` (version 1), `vscode-git` (version 1; immutable commit details need 2) and `vscode-pty` (version 1). They are not model tools: they do not pass model-tool approval and are available only to the administrator web interface for Nodes admitted to the authorization tree. A Node that declares `services` in `list` can serve them over one long-lived pipe to the same `command`/`args`. A one-shot request per file or Git call is not used: Code issues many small concurrent requests, the one-shot admission limit of eight would reject them, and every call would re-enter the target environment.

### Connecting

Core starts the channel the first time a service is used, not at discovery. It launches the executable like any request, then writes one standard envelope line to stdin and **keeps stdin and stdout open**:

```json
{"protocol":"foxwarm-node-provider","providerId":"provider-id","requestId":"generated-request-id","operation":"connect","request":{"nodeId":"example-node"}}
```

`nodeId` is the local ID, as in every other request. The provider connects to that environment and writes one confirmation line using the usual response envelope. It must echo `protocol`, `providerId`, `requestId` and `operation` exactly:

```json
{"protocol":"foxwarm-node-provider","providerId":"provider-id","requestId":"generated-request-id","operation":"connect","ok":true,"result":{"nodeId":"example-node","services":{"vscode-fs":1,"vscode-git":2,"vscode-pty":1}}}
```

`result.nodeId` must repeat the requested local ID, and `result.services` lists the services and versions this process actually serves; those versions are the ones in force for the channel. Core starts a channel only when the `list` declaration already satisfies the requested service version, so the confirmation should not report less than the declaration (a lower confirmed version makes later requests for the higher version fail with `UnsupportedService`). A failure uses the normal `ok:false` error envelope, whose safe message is shown to the administrator. An identity mismatch, a different `nodeId`, a malformed confirmation, an early exit, or no confirmation within `timeoutSeconds` fails the start, terminates the process and is not retried. Unsolicited frames before the confirmation are invalid.

### Frames

After confirmation both directions exchange newline-delimited JSON objects (one UTF-8 JSON text per line, LF terminated, no embedded newlines) using the same `node_service_*` frames as resident Nodes:

| Direction | Frame | Fields |
|---|---|---|
| Core → provider | `node_service_request` | `requestId`, `service`, `operation`, `args` |
| Core → provider | `node_service_command` | `service`, `operation`, `args` (one-way; no reply) |
| Provider → Core | `node_service_response` | `requestId`, `result` (object) |
| Provider → Core | `node_service_error` | `requestId`, `error`: `{ "code", "message", "statusCode" }` (HTTP 400–599) |
| Provider → Core | `node_service_event` | `service`, `event` (object) |

The operations, arguments, results and event shapes of the three services are exactly those of resident Nodes, so a provider implementation maps one-to-one onto them: `vscode-fs` `stat`, `read-directory`, `read-file`, `write-file`, `create-directory`, `delete`, `rename`; `vscode-git` `status`, `commit` (2), `content`. Requests can be outstanding concurrently and replies can arrive in any order; correlate by `requestId`. A reply for an unknown or finished request is ignored. Any other frame type, malformed JSON, or an event for a service the channel did not confirm ends the channel. Service request deadlines are 30 seconds except for browser calls. Core does not retry or replay a request whose outcome is uncertain.

`vscode-fs` requires absolute paths in the target's POSIX-style namespace and rejects relative ones with `InvalidPath`. `read-directory` may also accept exactly `~` for the home directory and then adds its absolute `path` to the result; one that doesn't answers `InvalidPath`. Code can open a Provider workspace only with a usable absolute root, so a Node that declares services should also give an absolute `defaultCwd`. Content crosses as canonical base64; a file of up to 50 MiB is read or written in a single frame.

### Browser tools

A Node with `"browser": 1` in `services` offers the managed headless `browser_*` tools. Declare it consistently in `list` and confirm it on `connect`. Earlier readers ignore unknown services. Core owns the tool definitions, discovery and Node authorization in both file and hosted deployments. Each authorized call sends a `node_service_request` with `service: "browser"`, the exact tool name as `operation`, and the original tool arguments as `args`. Return the managed browser host's result object (including inline screenshots) or its error message. Tab IDs are integers local to one connection. Reject screenshots larger than 32 MiB (before base64 encoding) with a service error for that request; do not interrupt the shared channel. Browser requests have a two-minute deadline. On cancellation or timeout, Core sends a one-way `node_service_command` for `browser`, operation `cancel`, `args: {"requestId":"…"}` on the same connection. Abort just that call; ignore unknown or completed IDs.

The CLI implementation requires Node.js and the adjacent browser host bundle. It shares one browser across Sessions on the connection, denies downloads, closes Chromium after five idle minutes and ends it on disconnect. Use `browser_open` to start again. The Provider may provision Chromium on demand: keep the declaration stable, and set `FOXWARM_BROWSER_INSTALL_HINT` in the CLI environment to return installation instructions when no executable is found. `PUPPETEER_EXECUTABLE_PATH`, if set, must identify the executable whose presence indicates installation. The next call checks again. The CLI does not install software.

### Terminals

`vscode-pty` is the only service with a continuing Node-to-Main stream. Its operations are `create` (`cwd`, `cols`, `rows` → `{ "terminal": descriptor }`), `list` (`{ "terminals": [...] }`), `get` (`terminalId` → `{ "terminal": descriptor | null }`), `attach` (`terminalId` → `{ "terminal", "backlog" }`), `close` (`terminalId`) as requests, and `detach`, `input` (`data`), `resize` (`cols`, `rows`) and `code-result` as one-way commands. A descriptor has `id`, `shell`, `cwd`, `cols`, `rows`, `createdAt` (ms) and `pid`.

- Output and exit are events: `{ "type": "output", "terminalId", "data" }` and `{ "type": "exit", "terminalId", "exitCode", "signal", "cwd"? }`. Output is sent only while the terminal is attached. The `attach` response carries the recent output backlog, and the provider must write it before any later output event for that attachment; Core publishes the response to the browser before processing the next frame. A failing command (which has no reply) is reported as `{ "type": "error", "operation", "terminalId", "error": { "code", "message", "statusCode" } }`.
- Terminal IDs need be unique only within the Node. Core never shows them to the browser unchanged for a Provider Node: it derives the browser identity from the qualified Node ID and the terminal ID, and sends only the Node's own ID back. Two Nodes of one or different Providers may therefore return the same ID.
- Losing the channel is not a terminal exit. Core reports a transport error to attached browsers and keeps the terminal record. Core lists terminals only for Nodes whose channel is already live and never starts a channel just to list, so an idle Node is not contacted by the web interface's terminal list; creating or attaching a terminal, or opening Code, starts it. After the next generation connects, Core lists or gets the terminal again; if the provider returns it, it is usable, and `get` returning `null` removes the record. Because the channel is a child of Main, whether terminals survive it is the provider's choice. A provider whose terminals end with its process should say so (for example in `dataRetention`); one that keeps them should return them from `list` after reconnect.
- A shell `code` helper that opens a file or folder in Code is optional: the provider sends `{ "type": "code-request", "terminalId", "requestId", "request": { "kind": "openFile"|"addFolder", "path", "startLine"?, "startColumn"? } }` and Core answers with a `code-result` command (`requestId`, `ok`, `message`/`error`). Without it the terminal still works.

### Using a CLI Node as the target

A provider need not implement the services itself. The CLI Node binary can serve exactly this channel on a pipe the caller owns: `foxwarm-node --stdio` (no other options). A provider's `connect` can therefore reduce to starting that command inside the target environment, for example `docker exec -i CONTAINER foxwarm-node --stdio` or `ssh HOST foxwarm-node --stdio`, and relaying bytes in both directions.

- The process first writes one line `{"type":"node_stdio_ready","services":{"vscode-fs":1,"vscode-git":2,"vscode-pty":1}}` (`vscode-pty` only on supported platforms). The provider turns it into the `connect` confirmation above (`nodeId` from Core's request, `services` from the line). The provider declares the same services in `list`.
- After that stdin accepts only `node_service_request` and `node_service_command` frames for the announced services, and stdout carries only `node_service_response`, `node_service_error` and `node_service_event`. Any other frame (a model tool call, exec, an unknown type or service) ends the process with exit code 2 without running anything: this mode accepts no general tool-call or exec frames. There is no pairing, token, credential file or outbound connection; whoever holds the pipe is the administrator's own channel.
- Stdin EOF ends the process. Its terminals end with it (terminals do not survive the channel in this mode), so the provider should close the relayed pipe's stdin on EOF and make sure the remote process ends (the CLI does so itself on EOF; a relay such as `ssh` or `docker exec` must also propagate it). Frames use the same 72 MiB limit. Diagnostics go to stderr; stdout carries frames only.
- The optional `code` shell helper works unchanged: the CLI emits the `code-request` terminal event and Core answers with `code-result`.

### Limits

Each frame in either direction is limited to 72 MiB (a 50 MiB file is about 67 MiB as base64 plus its envelope). An oversize or unterminated frame ends the channel. Core drains the Provider's stderr continuously; a hosted replica records each logical line in its owning tenant’s masked log, tagged with its Provider. Lines over 64 KiB are truncated with a marker; file mode discards stderr; the one-shot stderr limit does not apply to a channel, and diagnostics are never returned to callers. The eight active one-shot requests per provider do not count channel requests.

### Lifecycle

There is one channel per Node, started lazily and shared by all callers. The channel is a **transport generation**. The generation ends when the provider process exits, stdout closes, a frame is invalid, a write fails, discovery no longer reports the Node ready with services, or Main shuts down or restarts. Core detects disconnection by pipe EOF and process exit only; there is no heartbeat. To end a channel Core closes stdin and gives the process a short time to exit before terminating it, so a provider must exit when stdin reaches EOF and release its environment connection (for example the `ssh` or `docker exec` child). When a generation ends, outstanding requests fail with `NodeUnavailable` and their effects are not retried, and attached terminals receive a transport error rather than a process exit. The next use starts a new generation with a new `connect`; earlier requests are never replayed, and a stale endpoint is never moved to the new generation.

Because the channel is a child of the Main server, it always closes when Main restarts. Whether state behind it survives (for example, running terminals) is the provider's choice. A provider that keeps terminals across channels should list them again after reconnect and describe that retention in `describe.description` or `dataRetention`, as exec retention is described.

## Bounds and failure handling

- Request JSON: 4 MiB; list and process metadata stdout: 256 KiB.
- Filesystem stdout: 8 MiB; description/lifecycle stdout: 512 KiB; lifecycle details: 64 KiB.
- Parameter schemas: 16 KiB each; stderr: 64 KiB; Nodes per provider: 100.
- Active requests per provider: 8; configured deadline: 1–300 seconds, default 90; poll deadline capped at 5 seconds.
- Service channel: one per Node; `connect` confirmation line 64 KiB within the configured deadline; 72 MiB per frame; service requests 30 seconds (browser: two minutes).

Malformed, multiple or oversized responses, identity mismatches, abnormal exits, cancellation and deadline failures terminate that RPC without fallback or automatic replay. The transport bounds graceful-first termination and direct-child exit confirmation; raw stderr and launcher paths are not returned. An `exec-start` transport failure may still have caused a remote effect.

Executable providers remain unavailable to external MCP principals. The existing authenticated CLI external-owner path, credentials, protocol negotiation and completion acknowledgements are separate and unchanged.
