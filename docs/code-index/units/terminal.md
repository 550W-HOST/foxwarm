# Unit: Terminal and Code helper services

Files: `dotnet/Foxwarm/Terminal/TerminalOwners.cs`, `dotnet/Foxwarm/Terminal/TerminalClient.cs`, `dotnet/Foxwarm/Terminal/TerminalRegistry.cs`, `dotnet/Foxwarm/Terminal/TerminalRouter.cs`, `dotnet/Foxwarm/Terminal/TerminalRouter.Remote.cs`

## Purpose

Owns local PTY registry, native process/session lifecycle, terminal client protocol, and Code helper IPC used by WebUI terminal/workbench routes.

## Stable methods and callers

- `TerminalRegistry` creates/looks up/attaches/detaches terminal sessions, tracks owner/session/target metadata, and publishes realtime terminal events.
- The [shared primitive library](./dotnet-node-primitives.md) owns `TerminalNative`, ConPTY and same-executable helper IPC; Main retains registry, HTTP/authentication and browser/control ownership. `TerminalNative` starts the platform PTY/process, reads/writes bounded frames, handles resize/close/exit, and disposes process resources. Linux retains its owned native shim; Windows 10 build 17763+ uses kernel32 ConPTY with independent input/output pipes and a retained exact process handle. ConPTY creation clears inherited standard handles, resize uses signed COORD limits, and close drains output while ClosePseudoConsole terminates attached applications. These terminal resources belong to Main shutdown, unlike independent exec. Local terminal cwd retains native `Path.GetFullPath` behavior, including the Windows current-drive `/` root used by the ordinary WebUI; mapped Code drive paths are converted before that resolution.
- `TerminalClient` validates client messages/acks and maps them to registry/native operations; `CodeHelperServer` serves the shared Code helper IPC endpoint with auth/path checks. Windows uses a current-user-only named pipe and PowerShell/cmd launchers for the same executable. `NativeHelperEntry.TryRunAsync` dispatches that helper before either Main composition or Desktop UI/mutex initialization, including the reduced Desktop package. The CLI dispatches the same helper before connection/pairing. Helper JSON is explicit and native-publish compatible; managed launchers use the actual entry command, not the shared library DLL. Main alone supplies its Windows Code path mapping. See [Code path mapping](../threads/code-integration.md#d-code-real-path-uri) for drive-path presentation and native dispatch.

Callers: host `Program.cs`/`HttpServer`, `WebUIChannel.Terminal`, Code workbench routes, React terminal/workbench units, and shared Code IPC. Terminal process state is not Session history authority.

## Browser ownership

[2026-12-21] Administrators, including the instance token, share the original pool. A member’s terminal is listed, looked up, attached or closed only by that verified principal (kind and stable ID), through a [currently authorized work Session](../threads/code-integration.md#d-member-node-access) on its Node. The Session authorizes a connection, not the process lifetime. Multiple users on the same Node can share an OS account, files and processes.

`TerminalOwners` records member ownership when creation returns an ID. No list waits on a lock held across a local, remote or Provider create. The private `terminal-owners.json` state document retains remote ownership across Main restarts because resident Nodes keep detached PTYs. Local ownership ends with the local process. Legacy terminals without a member entry belong to the administrator pool. Ordinary detach and transport loss keep ownership; confirmed exit and close release it. A successful Node list also prunes missing IDs known on that Node before the list started, including PTYs that exited while Main was down. Offline Nodes and failed lists establish no absence.

## Remote router

`TerminalRouter` keeps `TerminalRegistry`/`TerminalNative` as the local PTY implementation and uses `NodeProviderRegistry` service routing (resident Nodes and admitted executable Providers) for advertised `vscode-pty` for remote create/list/get/attach/input/resize/detach/close. Remote records are transient browser attachment descriptors, not durable Main process ownership. List/get after reconnect or a Main restart query the unchanged CLI service and rediscover actual process IDs; missing/offline services do not invent terminal success or fall back to Master.

List responses register returned descriptors and return the observed snapshot; absent entries do not delete cached records or disconnect live attachments, including terminals created while an older list is in flight. Definitive get-null, exit, explicit close and connection lifecycle signals retain their existing cleanup behavior.

A list asks all live Nodes at once and waits two seconds for each. A Node that lost power or its network stays connected until WebSocket keep-alive ends the connection, about 40 seconds later, and must not hold up the other Nodes' terminals or the WebUI's sidebar count. Until then the list keeps the terminals last known on that connection: a Node reports every exit on a live connection, so silence doesn't mean they ended. Once the connection ends they leave the list, as for any offline Node. The request itself runs on to the service deadline, so a late answer still registers terminals, and an abandoned send can't abort the Node's connection. A terminal that closed while the list waited is left out: closing released its owner, so its row would otherwise pass for an administrator's.

Known limit: right after a Main restart nothing is known yet, so a list made while a Node is silent omits that Node's terminals, and Code opened at that moment doesn't restore them until it is reloaded.

Looking up an ID Main doesn't know (after a restart) also asks all live Nodes at once, returns as soon as one has it, and otherwise waits for each answer up to the service deadline. If none has it but a Node timed out or disconnected without answering, get, attach and close fail with that Node's `NodeTimeout` or `NodeUnavailable`. The WebUI shows a not-found terminal as no longer running, so only Nodes that answered can establish it.

Provider Nodes' terminal IDs are unique only inside the Node, so the router keys remote records by a browser identity derived from the qualified Node and terminal ID (`pn.<base64url node>.<base64url id>`, deterministic across reconnects and Main restarts) and sends only the Node's own ID back; resident Nodes keep their IDs. Terminal listing never starts a Provider channel: it asks resident Nodes and Provider Nodes whose channel already has a live generation (`LiveServiceNodes`/`LiveServiceTarget`), while `Supported` comes from the discovery projection, which spawns nothing. The WebUI lists on every page load, so an idle Provider environment is not touched; creating, attaching or getting a terminal (and Code) starts the channel, and its terminals are listed from then on, including ones a retaining Provider kept across a Main restart. A channel generation ending is a transport error to attached browsers, not a process exit, and the record stays until get-null, exit or close; whether the Provider keeps terminals across channels is its documented choice.

One Node attachment fans out ready/backlog/output to multiple browser clients. Attachment readiness publishes before subsequent same-socket output events. Final browser/page/extension detach releases that service attachment; explicit user close sends the kill operation. A Node disconnect closes affected browser streams with a transport error, not a fabricated process exit. Host-finished streams (Node disconnect, exit, explicit close) send their final error/exit frame and a WebSocket close, then wait up to one second for the browser's close answer before cancelling the receive: cancelling a pending receive aborts the connection and can discard those final frames. A browser-initiated close receives the host's close response. Returned Node/Session fields are not authority: routing and helper targets use the captured authenticated endpoint and terminal identity.

Only one live opt-in `control=code` client owns helper requests. Ordinary streams receive process output but no Code control. Pending callbacks bind terminal, request ID, owner and connection generation; a second client cannot acknowledge or take over an active owner's request. Owner detach rejects its pending callbacks, disconnect clears them, and old ACKs do not bind to a replacement attachment. Valid helper requests retain the official bounded payload, absolute remote path and line/column semantics. `code-result` returns over the exact authenticated service endpoint. This adds no general remote OS abstraction or Provider lifecycle.

## Contract and side effects

Terminal routes require normal host auth and deployment-relative identifiers. PTY exit may hold a snapshot of browser clients while ordinary detach disposes one of them. Finishing that snapshot synchronizes lifetime cancellation with disposal; a retired client must not throw and prevent PTY cleanup. PTY failure/exit produces explicit terminal events; it does not mutate Session queue or report a model turn completion. Code helper file/Git capabilities remain bounded by the Code server and Main tool/path policy.

## Design decisions

- [2026-07-09] Terminal backend sessions must not bind to Foxwarm chat sessions. Terminal creation is cwd-based (`cwd`, plus optional `nodeId`, `cols`, `rows`), and close semantics are kill-the-backend-PTY.
- [2026-07-14] The terminal helper uses terminal-scoped local IPC and a single most-recent Code-capable control owner. It must not broadcast open requests to multiple restored browser terminals or treat ordinary main-WebUI terminal clients as Code owners.
- [2026-07-14] Keep the browser REST/WebSocket terminal contract and master-local terminal manager unchanged at the boundary; add node routing behind the same API so Code and the main WebUI terminal do not need platform-specific transports.
- [2026-12-03] The router exists wherever the Code workbench does (`RuntimeCapabilities.CodeWorkbench`); its local `TerminalRegistry` only with `MainTerminals`. Without a registry a master request (named, or the default without `nodeId`) fails with the `MasterUnavailable` text and never reaches another Node; list, get, attach and close see only Node terminals, and the list is `supported`. ([hosted Code](./hosted-capabilities.md#d-hosted-code-terminals))

## Tests

`mainHostSilentNodeTerminals.e2e.mjs` stops a real CLI Node process with its connection open. It covers prompt listing, the retained terminals and sidebar count, terminals closed while a list waits, and lookups after a Main restart.

`packages/webui/test/mainHostCode.e2e.mjs` proves the shell's `cd`/`pwd` file effect and waits within the same bound for the same terminal PID to report its prompt-published cwd before testing reload, detach-only tab Close and kill from the sidebar terminal list.

`HostedCodeTerminalTests` exercises Node terminal creation, streaming, resize, termination and master refusals through a non-owner front. `hostedCode.e2e.mjs` drives the Node terminal inside the hosted Code workbench.
