# Unit: ACP Agent entry

Files: `dotnet/Foxwarm/Sessions/AcpBinding.cs`, `dotnet/Foxwarm/Sessions/Acp/AcpEditorConnection.cs`, `dotnet/Foxwarm/Sessions/Acp/AcpAttachment.cs`, `dotnet/Foxwarm/Sessions/Acp/AcpConversation.cs`, `dotnet/Foxwarm/Sessions/Acp/AcpInteractions.cs`, `dotnet/Foxwarm/Sessions/Acp/AcpWorkspace.cs`

Secondary files: `dotnet/Foxwarm/HttpServer.cs`, `dotnet/Foxwarm/Tools/ToolRegistry.cs`, `dotnet/Foxwarm.Tests/Sessions/AcpAgentTests.cs`, `dotnet/Foxwarm.Tests/Sessions/AcpWorkspaceTests.cs`, `packages/webui/test/mainHostAcpAgent.e2e.mjs`

Bridge: `dotnet/Foxwarm.NodePrimitives/AcpWire.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpBridge.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpProfile.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpProject.cs`, `dotnet/Foxwarm.CliNode/Acp/AcpMcp.cs`

## Editor bridge

`Foxwarm.CliNode acp login --profile NAME --url BASE_URL` reads a dedicated Bearer credential on stdin, verifies it over the prefixed `/acp_ws` route, and atomically installs a private user profile. Only loopback allows cleartext HTTP. `acp --profile NAME --agent ID` speaks newline-delimited ACP v1 on stdio; `--live-updates` enables out-of-turn text for clients such as Zed. Initialization is local and negotiates only list and load beyond the required baseline. `acp disconnect --profile NAME` ends active bridges of that user profile.

The versioned private socket separates editor RPC from per-attachment project requests and receipts. A project worker re-enters the CLI on a private pipe so abrupt bridge death closes its input. The local workspace supplies the primary cwd for `NodeFileTools` and a private `NodeExecManager` registry. Only editor-provided stdio MCP commands, arguments and environment reach `AcpMcp`; Main receives tool declarations and results. Losing the pipe ends these servers and stops tracked commands best-effort. The bridge never writes diagnostics on protocol stdout.

## Enrollment and Session authority

The [dedicated access identity](./dotnet-access-identities.md#d-config-shared-access-identities) can create native Sessions in the configured Agents and reopen only the projects it enrolled. `CreateNamedAsync` saves `acpBinding` (grant ID, primary cwd, stable workspace Node ID) together with the initial placement. The random Node suffix identifies the project on the wire. `SessionCatalog.AcpRows` pages the file catalog by that suffix, filtered by grant, current Agent and optional exact project root. A missing projection confers no access.

Renaming within an Agent preserves the binding. A cross-Agent move removes it from authority and catalog. Clear retains the binding. Fresh child and fork creation do not copy it. Execution rights follow the current parent chain independently of the right to open a Session.

`HttpServer` registers `/acp_ws` relative to the deployment prefix. `AcpEditorConnection.AcceptAsync` requires the `foxwarm-acp-v1` subprotocol, a dedicated Bearer header, no browser Origin and no query. This entry requires a file catalog, a master Node and no executable Provider named `acp-workspace`. The bridge uses WSS without redirects or cookies, except for WS on loopback. `AccessConfiguration.Changed` revokes a changed principal immediately. The connection rechecks the principal and current Agent, binding and exact owner before admission, dispatch and delivery. A second connection cannot steal a project. A same-connection reload replaces an idle attachment, including its local MCP list. Switching the Session away from the project ends that attachment; load refuses to switch it back.

## Turns, load and interactions

`AcpAttachment.StartAsync` subscribes before taking the owner snapshot. Its synchronous [foreground observer](./session-turns.md#foreground-submission-and-observation) only queues events. `AcpConversation.Effective` walks the surviving active context blocks, follows their actual child IDs (legacy ranges when absent), reads the raw spans from the effective Archive in pages and overlays active messages by sequence. A missing required member fails load. Replay is read-only. The load response precedes queued later events and any pending interactions. The sequence boundary suppresses overlap; a broken event stream, overflow or invalidated history version requires a new load.

`session/prompt` submits text and textual resource references through the native owner. Only the submitting ticket can cancel its segment. Busy directs the user to WebUI. The matching `Ended` follows all preceding committed updates and closes the prompt once, including suspension, cancellation and typed model limits. A refusal retained in history ends the turn or reports a failed request. Disconnect revokes the handle and leaves admitted work with the owner. A new wake does not complete the earlier RPC again. Clients without live updates see new independent work on load and can receive negotiated notices. There is no advertised close, resume, native subagent, model, usage, form or v2 surface.

Project only committed visible chat and bounded tool previews, masking known secrets. Exclude internal events, thoughts, sender data and the client's live user echo. Stable tool IDs use message sequence and part index. Questions use ordinary text and options; secret entry stays in WebUI. `AcpInteractions` projects a pending approval only for a current approver with safe, complete details. Allow and reject are one-time options. The current waiter, policy and save lane decide together with WebUI; stale answers have no authority. A disconnected project cancels only approvals that depend on that generation. Other pending work remains available in WebUI.

## Temporary execution authority

`acp-workspace/<opaque-id>` identifies one project. The attachment is an in-memory root for tool authorization, outside resident Node registration and executable Provider discovery. The selected Node survives disconnect as an offline target. Both regular children and forks, including WebUI forks, can use it while the live parent chain leads to the bound owner. `ToolRegistry.ResolveAsync`, policy assessment, approval settlement and dispatch retain the concrete attachment. No other Session, inbound MCP principal or Code service gets this capability.

The project root is a working directory, with the local account's ordinary path and symlink access, including paths outside the project. Explicit command cwd applies to that command alone. Only `read`, `write`, `edit`, `get_default_cwd` and `exec` are exposed. `secretEnv`, transfers, script source files, PTYs and other Node capabilities stay unavailable. `UnifiedTools` discovers project stdio tools dynamically as `mcp:editor-<escaped-name>/<tool>`. An unavailable or conflicting mapping cannot fall through to a configured service. Search, describe and dispatch share the same Session view. Results go through MCP normalization, masking and output controls. Attachment changes never modify the request prefix or the default tool declarations.

A workspace receipt belongs to one socket, project generation and call. Unsent operations report that they never started. Unacknowledged dispatched operations report uncertain effects. There is no automatic retry. Background commands reserve an `exec_acp_` ID with the existing [remote exec authority](./remote-exec.md). Foreground cancellation stops waiting. Disconnect or completion settles the claim once and delivers the actual result or loss using the ordinary Session event and wait path. On startup `RecoverBackgroundWaitsAsync` settles persisted waits on these IDs with a loss event, without assuming that a local command stopped successfully.

## Validation

`AcpAgentTests` covers enrollment, ancestry, generation fencing, Agent moves and effective multi-page replay. `mainHostAcpAgent.e2e.mjs` drives a minimal stdio client and real Main plus controlled transport failures, including a server crash. `FOXWARM_CLI_EXECUTABLE` selects a published bridge for the same checks.
