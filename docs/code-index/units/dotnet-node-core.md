# Unit: .NET Node core library

Files: `dotnet/Foxwarm.NodeCore/Foxwarm.NodeCore.csproj`, `dotnet/Foxwarm.NodeCore/AssemblyInfo.cs`, `dotnet/Foxwarm.NodeCore/NodeHost.cs`, `dotnet/Foxwarm.NodeCore/NodeCoreOptions.cs`, `dotnet/Foxwarm.NodeCore/NodeCredentialStore.cs`, `dotnet/Foxwarm.NodeCore/NodeClient.Pause.cs`, `dotnet/Foxwarm.NodeCore/NodeClient.Activity.cs`, `dotnet/Foxwarm.Tests/NodeCoreTestHost.cs`, `dotnet/Foxwarm.Tests/Tools/NodeCoreHost.cs`

## Purpose and boundaries

`Foxwarm.NodeCore` is the class library that runs a resident Node: the authenticated WebSocket client (`NodeClient` and its partials), native file tools and transfers, persistent exec (`NodeExecManager`), the fixed Code, terminal and [port-tunnel](./node-previews.md#data-path) services, the browser-tool adapter, proxy selection, path roots, the loopback trigger and its same-executable helper, and the embedded capability declaration. Its protocol, file, exec and trigger behavior is documented by the [.NET CLI Node unit](./dotnet-cli-node.md), which keeps owning those contracts.

`Foxwarm.CliNode` is a thin host executable over the library: argument parsing, signals, the interactive console (`ConsoleNode`, `InteractiveNode`), the stdio service mode (`NodeStdioHost`) and the browser host bundle beside the executable. Other host executables, such as a desktop Node app with a tray or menu-bar UI, embed the same core and supply the host options below.

- The library keeps the `Foxwarm.CliNode` namespace and the `Foxwarm.CliNode.Capabilities.json` resource name, so callers and tests are unchanged.
- Internals are visible to the CLI host, the desktop Node app hosts (assembly `FoxwarmNode` on both Windows and macOS), their shared layer `Foxwarm.NodeApp.Shared` and `Foxwarm.Tests`; a new host executable adds its own `InternalsVisibleTo` entry. NodePrimitives grants the library and the app assemblies the same internal access the CLI had.
- `NodeClient.ProtocolMin`/`ProtocolMax` are the Node protocol range the client offers; hosts name download channels after `ProtocolMax`.
- The library is AOT- and single-file-analyzed and RID-specific, like NodePrimitives, so a host's runtime identifier reaches the native PTY resources.
- Every host option is additive. Without them the client behaves exactly as the CLI did before the split; the CLI sets none of them.

## Host executable contract

Every host dispatches the same-executable helper modes before any other startup, in this order: `NativeHelperEntry.TryRunAsync` (`--code-helper`), `LocalTriggerHelper.TryRun` (`--local-trigger-helper`), `ExecNative.Helper` (`--exec-paths`, `--exec-launch`, `--exec-launch-windows`). Detached exec launchers, the trigger script and the `code` wrapper re-enter the running executable.

A GUI-subsystem Windows host has no console of its own. Both helpers that a shell starts, `--code-helper` and `--local-trigger-helper`, attach the parent's console (`NativeHelperEntry.AttachParentConsole`), and both generated PowerShell scripts run the helper as `& <exe> … | Out-Host`, so PowerShell waits for it, shows its output and still reports its exit code through `$LASTEXITCODE`. For a console executable the attach is a no-op and the pipeline changes nothing.

`NodeHost.Executable` names the managed executable that Windows exec launches re-enter. It is null for host executables (the entry assembly is the host). A process whose entry assembly is not a Node host, such as the test runner, sets it; `Foxwarm.Tests` sets it to the CLI assembly in a module initializer.

## Host options

`NodeClientOptions` keeps its positional CLI parameters and gains init-only options:

| Option | Contract | CLI value |
|---|---|---|
| `CredentialStore` | `INodeCredentialStore` with `Load`, `Save`, `Delete`. Load runs before every connection attempt; Save after pairing approval and after the first registration of explicit credentials; Delete when a pairing-token client falls back to pairing after rejection. | `NodeCredentialFile` over `--credentials-file`, or none. |
| `LaunchFacts` | `NodeLaunchFacts` (method, platform, directories, mode, scope, version) sent as registration `launchInfo` instead of reading `FOXWARM_NODE_LAUNCH_*`, so a host need not export launch variables to every exec child. Platform defaults to the running OS. | Null: the environment variables, as before. |
| `OnConnectionState` | Typed `NodeConnectionEvent`s, in addition to `OnStatus` and the console lines. | Null. |
| `ReconnectDelay` | Delay before the next attempt from `NodeReconnectContext` (how long the last connection stayed registered, and the classified reason it ended). `Timeout.InfiniteTimeSpan` waits for `Kick()`. Pairing approval still reconnects after 250 ms. | Null: fixed five seconds. |
| `BaseEnvironment` | The environment that exec commands and new terminals start from instead of this process's, read at each launch so a host can refresh it. Reserved Agent variables, secrets and wrapper variables are applied on top as before. A terminal's `SHELL` comes from it; `FOXWARM_NODE_PTY_SHELL` still comes from the process. | Null: the process environment. |
| `OnActivityChanged` | Called after the activity snapshot may have changed. | Null. |
| `HostTools` | `INodeHostTools` (NodePrimitives `NodeHostTools.cs`, the seam Main's `master` also takes from the Desktop app): tools the host adds to this Node, such as the app's [desktop tools](./node-app-desktop.md). A `HostToolException` failure is delivered with its code. Their definitions join every registration's `capabilities.tools`; Session `tool_call`s of the names `Handles` accepts go to `Execute` with a token linked to Main's `tool_call_cancel` (registered before queueing, like exec and browser calls), Pause and the connection's close. External owners keep their allowlist and never reach them. | Null. |

`NodePaths(startup, agentsRoot, stateDirectory)` takes the explicit roots. An explicit Agents root makes each Agent directory `<root>/<agent>` and ignores `FOXWARM_AGENT_DIR`/`FOXWARM_AGENTS_DIR`; recovery enumerates that root. An explicit state directory holds the trigger token and metadata, PTY state and the external-owner exec namespaces. Without them the CLI derivation is unchanged: Agents from the environment or `agents` under the startup directory; state beside the credential file or in `state` under the startup directory. The startup directory stays the external-owner default cwd.

`NodeCredentialFile` is the CLI's format: it reads any object with nonempty `nodeId` and `authToken`, writes `{nodeId, authToken, pairedAt}` owner-only on Unix, and reads or writes `baseUrl` only when present, so CLI files are read-compatible in both directions.

## Connection states

Main's close reasons are classified after a connection ends:

| Close | State | Console line |
|---|---|---|
| 1008 containing `Invalid node credentials`, no pairing token configured | `CredentialsRejected` | `[credentials_rejected]` |
| 1000 `Node connection replaced` | `ConnectionReplaced` | `[connection_replaced]` |
| 1000 `Node credentials removed` | `CredentialsRemoved` | `[credentials_removed]` |
| 1000 `Node credentials replaced` | `CredentialsReplaced` | `[credentials_replaced]` |
| 1000 starting `Node renamed` | `Renamed` | `[renamed]` |
| other closes | `Disconnected` | none |

The existing `[disconnected] code=N` line stays and the reason line follows it; the CLI keeps retrying every five seconds. With a pairing token, the 1008 path keeps its existing credential deletion and pairing fallback. `Incompatible` carries Main's offered range when the incompatible frame (`masterProtocol`) or the rejected negotiation (`nodeProtocol.master`) supplied a valid one; reconnect stops as before. The other events (`Connecting`, `Registered`, `Disconnected` with close code and reason, `ConnectionError` with the exception type and a failure class (`NodeConnectionFailures.Classify`: address not found, refused, timed out, certificate not trusted, other TLS failure, a non-101 upgrade answer, or other; derived from exception types and codes, with certificate refusal taken from the validation result the connection records, never from exception messages), `Reconnecting` with its delay, pairing events, `Paused`, `Resumed`) accompany the existing lines. No event carries a token or a credential-bearing URL.

`NodeReconnect.Backoff()` is the app policy: full jitter, uniform in `[0, ceiling)`, with the ceiling starting at 1 s, doubling per attempt to 60 s, and returning to 1 s once a connection stayed registered for 60 s. `Kick()` ends the current reconnect wait and starts an attempt now; it does nothing while connecting, connected or paused. A host chooses slower or indefinite waits for particular reasons, such as `CredentialsRejected` or `ConnectionReplaced`, by wrapping the policy.

## Pause and the admission gate

The admission gate is separate from `ToolCallInterceptor`: installing the interceptor removes `externalToolOwner` from the advertised capabilities and refuses external calls, which Pause must not do.

`Pause()`:

1. Closes the gate. Tool calls (Session and external), Code/Terminal service requests and commands, and file transfers dispatched after this point get a definite error before any effect: `tool_call_error` with code `node_paused` and message `node_paused: Paused on this computer` (`execStarted: false` for exec), `node_service_error` with code `Unavailable` and status 503, or `file_transfer_error` with that message. Main's Stop (`tool_call_cancel`) and `exec_control_request` stop are still honored, as are external releases and result queries.
2. Ends the foreground wait of every admitted exec, Session or external, through the same path as its timeout: `remote_exec_background`/`external_exec_background`, the ordinary "still running" result and a later completion. Browser calls are cancelled through the host's cancellation. Other admitted calls get up to 10 seconds.
3. Closes the connection with 1000 `Paused on this computer` (aborting it if Main doesn't answer within five seconds, or cancelling a connection attempt) and suspends reconnecting. `Pause()` returns after the close.
4. Leaves background commands running. Their completions wait in the existing reconcile retry and are delivered after Resume, within the 24-hour tracking limit. Terminals stay alive and reattach after Resume.
5. Makes the loopback trigger answer authenticated requests with 503 `{"error":"Paused on this computer"}`.

`Resume()` reopens the gate and connects at once. Persisting the paused state across restarts belongs to the host.

## Activity and local stop

`NodeClient.Activity()` returns a read-only snapshot: running execs of Sessions and external owners (a tracked exec whose status file exists has finished and is left out while its completion waits for delivery, for example during Pause) (exec ID, Agent and Session or external ID, first nonblank command line, start time, foreground or background, PID, whether a stop was requested), ordinary tool calls in flight (call ID and tool name only), the terminal count and the number of file transfers in flight. It carries no arguments, output or file contents and no approval semantics.

`NodeClient.StopLocally(exec)` stops a tracked command from the computer it runs on, foreground or background, Session or external, through the shared `ExecStop` with `stopRequestedAt` and `stopSource: "local"` on its record. A foreground result then adds the line `Stopped on this computer.`; a completion's first line says `Stopped on this computer` instead of `Stopped on request`. Outcomes match Main's stop: `stopped`, `killed`, `ended`, `finished`, `already-requested`, `not-found`.

## Validation

They cover credential-file read and write compatibility, a custom store for connection and pairing approval, explicit roots and trigger artifacts, launch facts, every classified close with its console lines and policy context, the CLI's fixed delay, incompatible ranges, the backoff sequence, `Kick`, the generated trigger scripts, activity snapshots, local stop of foreground and background commands, the base environment, and Pause: refusal before effect for each frame kind, foreground execs handed to the background, Main's stop during the drain, the 1000 close, no reconnect while paused, a completion queued while paused and delivered after Resume, and the trigger's 503. Exec tests start the detached wrapper with util-linux `setsid` because the test runner is not a Node host executable; they run on Linux.

The Windows GUI-subsystem trigger path (console attach and the `Out-Host` pipeline in a real PowerShell) is exercised only where a Windows host executes it; the generated script text is covered on every platform.
