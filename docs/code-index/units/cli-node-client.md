# Unit: CLI node client

Files: packages/cli-node/src/client.ts, packages/cli-node/src/fileStream.ts, packages/cli-node/src/fileStream.test.ts, packages/cli-node/src/nodeProtocolCompatibility.test.ts, packages/cli-node/src/sessionEventAck.test.ts, packages/cli-node/src/nodePtyService.ts, packages/cli-node/src/nodePtyService.test.ts, packages/cli-node/scripts/build-bundle.js, packages/cli-node-runtime/package.json, packages/cli-node-runtime/package-lock.json, `packages/cli-node/src/processTitle.ts`

The CLI advertises optional `execWaitCancellation` and keeps foreground exec controllers by exact call ID. `tool_call_cancel` interrupts only that call's wait; the usual partial-output/background registration and acknowledged completion remain authoritative. Pending approval is a cancellable pre-launch wait; the optional interceptor signal lets the TUI clear its prompt/timer, and the client returns `execStarted:false` even when an interceptor ignores cancellation. Late approval cannot launch the command. Late cancellation cannot address a handed-off exec. See [Stop and Run queued](../threads/message-processing-pipeline.md#d-pipeline-control-commands).

## Purpose

Current CLI capability negotiation advertises `unifiedEdit` and `programmaticToolData`; trusted call metadata reaches shared read/exec producers without widening ordinary results. Older peers keep native results. See [programmatic data](../threads/tool-dispatch-node-execution.md#d-dispatch-programmatic-tool-data).

Implements the full remote Node.js client: pairing/authenticated WebSocket connection, shared-tool execution, service dispatch, bidirectional file transfer, protocol heartbeat/reconnect, localhost trigger, session RPC, and optional node-local Code PTYs.

## Key exports

- `NodeClient`, `NodeClientOptions`.
- `CliNodeSessionSummary`, `CliNodeHistoryMessage`.
- `NodePtyService`, `loadNodePtyService`.

## Public `NodeClient` methods

- `connect()`, `disconnect()`.
- `startLocalTriggerServer()`.
- `sendSessionEvent(sessionId, message, eventType?, metadata?)`.
- `listBoundSessions()`.
- `getSessionHistory(sessionId, count=30)`.
- `sendSessionMessage(sessionId, message)`.

`listSessions()` is not the current API name. Auto-approve configuration belongs to the TUI, which implements it inside `toolCallInterceptor`.

These unchanged Session methods are also qualified against .NET Main through its [existing Node Session RPC owner](./external-nodes.md#current-contracts). `mainHostCliSessions.e2e.mjs` exercises actual client calls, normal ingress/model history, access denial, reassignment, bound Agents and restart without a browser.

## Stable sections

| Section | Responsibility |
|---|---|
| credential helpers | load/save/clear local approved credentials |
| local trigger | loopback HTTP server, random token, state files, helper script |
| connection setup | proxy-aware URL, pairing or auth headers, handlers, reconnect |
| heartbeat | client protocol ping/pong and stale-socket termination |
| message dispatch | pairing/auth, model tools, file transfer, services, session RPC |
| node PTY service | lifecycle, backlog, detach/reattach, helper IPC, output events |
| request helper | request-ID correlation for session RPC |

## Behavior

- Pairing mode sends `pair_request`; approved credentials are saved and the socket reconnects in authenticated mode before `node_register`.
- `--token` remains the shared pairing token. An explicit `--id` plus `--auth-token` takes priority over any old credentials file and saves the per-node credential with owner-only permissions after successful authenticated registration. Later file-only restarts do not need either token argument. The `pair_pending` status/logger carries the exact `/node approve <pending-id>` command, not a six-digit display code.
- Both messages advertise the current 1-3 core Node-protocol range. The client validates an explicit Master's selected/range response before starting persistent-exec recovery, treats a missing response as legacy generation 1, and accepts both persistent-exec ID grammars while continuing to generate petnames locally. A malformed/disjoint response emits a clear incompatible status, closes the unusable transport, and suppresses automatic reconnect until update/restart; a future Master quarantine response is retained for operator diagnosis. Canonical contract: [D-node-thread-core-protocol-compatibility](../threads/node-communication.md#d-node-thread-core-protocol-compatibility).
- Authentication failure clears local credentials and returns to pairing behavior.
- Client heartbeat sends WebSocket ping frames every 30 seconds, expects pong within 10 seconds, and reconnects after a 5-second delay.
- Model tool calls resolve against shared `nodeTools`, explicitly use the shared native file-operations backend in the CLI process, and may be rejected/timed out by `toolCallInterceptor`.
- An authenticated negotiated-v3 CLI Node advertises `externalToolOwner:1`; disjoint external calls are rejected before effect if malformed, mixed with Session/Agent fields, or unsupported. Its explicit external path supports file primitives, `get_default_cwd` and separately scoped persistent exec using process/selected cwd, without Agent-directory fallback. Shared-tab `browser_*` (Browser Node) remains unavailable here, and the TypeScript CLI has no browser tools. A Session-only TUI interceptor suppresses this advertised external feature instead of claiming calls it cannot approve. External background completion/result messages carry a distinct external owner and signed Main-issued capability, not a Session event. A released context cannot query results; local artifact cleanup waits for tracked commands to exit. An explicit `disconnect()` stops automatic reconnect.
- The client advertises optional `remoteExecBackgroundRegistration` support, installs one process-wide shared-tool completion dispatcher before exec-manager recovery, and initializes persisted exec registries after authenticated registration. A newly timed-out exec sends the structured `remote_exec_background` notice before its ordinary tool response; old Masters ignore the unknown capability/message, while current Masters authenticate it against an exact pre-dispatch reservation. Current tool errors include optional `execStarted` classification from the shared start hook, so Main can release definite pre-start reservations while treating absent/ambiguous old-peer errors conservatively. Unexpired Session completion events use correlated requests and resolve only after Master acceptance; rejection, disconnect, or missing ACK rejects delivery so persistent background exec reconciliation retains and retries the entry. The shared manager drops a background tracking record strictly after 24 hours without sending a completion event.
- Current shared tool image results use structured inline data; old node result reading exists only at the master ingress under [D-node-thread-tool-result-compatibility](../threads/node-communication.md#d-node-thread-tool-result-compatibility).
- First-party file tools attach successful resolved paths to a private result sidecar for dispatch extraction. External-owner tools do not acquire Agent path identities or display metadata. See [D-dispatch-native-agent-paths-and-code-targets](../threads/tool-dispatch-node-execution.md#d-dispatch-native-agent-paths-and-code-targets).
- File transfer retains shared JSON helpers for older requests. The Node.js CLI also advertises `features.fileStream:1` and handles streaming control requests: reads below 64 KiB reply inline; larger reads PUT the captured length, while writes GET into a same-directory temporary file and publish only after the declared length arrives. Data requests use the Node credential headers and the configured proxy, and disconnect cancels active HTTP transfers.
- `node_service_request`, `node_service_command`, and `node_service_event` are separate from model-tool interception.
- Optional `node-pty` is loaded from `FOXWARM_NODE_RUNTIME_DIR` or the sibling runtime package; service version is advertised only after success.
- New PTYs use the shared [independent launch environment](./shared-persistent-exec.md#d-independent-launch-tmux-context), removing hosting-pane tmux variables without changing the CLI process environment.
- PTYs keep bounded output, support detach/reattach, and use capability-bound local IPC for the terminal `code` helper.
- Explicit `close` replies only after the shell has exited. On Unix it sends SIGHUP, then SIGTERM and SIGKILL after one-second grace periods, matching the [.NET CLI Node](./dotnet-cli-node.md): an interactive shell can trap or ignore hangup, and bash can drop a SIGHUP that arrives while it runs `PROMPT_COMMAND`. Windows keeps the single node-pty kill.
- The trigger server binds loopback, requires its generated bearer token, and stops the listener on shutdown while retaining its token, metadata and helper files.
- The standalone client and TUI entry points set `foxwarm:node <node-id>` as a presentation-only process title, initially using the requested ID when available and refreshing it after pairing or registration supplies the canonical ID. Importing `NodeClient` as a library does not rename the embedding process.

## Dependencies

- `packages/shared/dist/nodeTools`, `fileOperations`, and `nodeCapabilities`.
- Shared node file-transfer and VS Code service dispatch modules.
- `masterProxy` for standard proxy handling.
- `packages/cli-node-runtime` for optional official `node-pty`.

## Design decisions

### D-cli-client-fixes-only

[2026-12-25, user decision] The TypeScript CLI Node (`packages/cli-node`) gets no new features, only bug fixes.

### D-cli-client-optional-pty

The native PTY runtime is a separate target package. Missing PTY support does not remove filesystem, Git, model-tool, file-transfer, or session capabilities.

## Canonical ownership

Terminal helper IPC is canonical in [D-node-thread-helper-ipc](../threads/node-communication.md#d-node-thread-helper-ipc).
