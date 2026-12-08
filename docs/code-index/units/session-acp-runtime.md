# Unit: ACP Session runtime

Files: `dotnet/Foxwarm/Sessions/External/AcpRuntimeConfiguration.cs`, `dotnet/Foxwarm/Sessions/External/AcpProfile.cs`, `dotnet/Foxwarm/Sessions/External/AntigravityProfile.cs`, `dotnet/Foxwarm/Sessions/External/AcpConnection.cs`, `dotnet/Foxwarm/Sessions/External/AcpSessionDriver.cs`, `dotnet/Foxwarm.Tests/Sessions/AcpRuntimeFixture.cs`, `dotnet/Foxwarm.Tests/Mcp/Fixtures/acp-peer-relay.mjs`, `packages/webui/test/mainHostAcpAgy.e2e.mjs`

## Goals and decisions

- **User goal:** run an external agent that speaks the Agent Client Protocol (ACP) as the model loop of a Foxwarm Session, starting with the Google Antigravity CLI (`agy`), with the agent's own login and model and Foxwarm's tools and authorization.
- **User-confirmed:** the selection is `runtime: "<configured name>"`, persisted as `runtime: "acp"` plus `runtimeName`. The creation parameter is a string with a static description. One agent home per configured runtime, signed in once by the operator and shared by its Sessions. Native agent tools are removed in four layers (see Antigravity profile). Conditional memory matches the configured name. The observed default model is shown. Approvals are capped below the agent's MCP call timeout. Clear starts a new context and keeps the agent's stored data. A leading slash is escaped; commands in the middle of a message are accepted. The agent version is recorded, not pinned. Real-agent qualification is a manual script.

This unit extends the [external Session runtime](./session-claude-runtime.md): the checkpoint, input frontier, Continue, exact-run credential, `/runtime/mcp` bridge, `ExternalRuntimeToolSupport` and lifecycle owners are shared. Only the ACP wire mapping, configuration and agent profiles are here.

## Configuration and selection

`acpRuntimes.<name>` in the startup configuration names a runtime: `profile` (required; `antigravity`), optional `label`, `executable` (default from the profile) and `credentialLifetimeSeconds` (1–86400, default 3600). Names match `^[a-z][a-z0-9-]{0,31}$` and cannot be `foxwarm`, `claude-code` or `acp`. Configuration validation rejects unknown keys and profiles at load. Profiles are compiled in; configuration never supplies arguments or environment.

`ExternalRuntimeState.ValidateSelection` checks the shape of a selection; `CreateNamedLockedAsync` rejects a name that isn't configured, listing the configured names. Whether a Session is ACP never depends on configuration: the authority stores the kind, and a removed configuration fails the next run before checkpoint mutation, so Continue resubmits the kept input after the configuration is restored.

`GET /api/setup/status` reports `capabilities.acpRuntimes: [{name, label, available, reason}]` from the same launcher check the driver repeats before each run (Linux, the runtime MCP listener, `setsid`, the launcher's execute access). It never runs the agent or reads its account.

## Checkpoint

The version-2 checkpoint of an `acp` Session holds `runtimeName`, `contextId` (a Foxwarm UUID naming the private directory `state/acp-runtime/<name>/sessions/<contextId>`), the agent-assigned `sessionId`, `cwd`, `agentVersion` (`initialize.agentInfo.version`), observed `model` and `thoughtLevel`, the input frontier and `lastResult` (stop reason, usage, context used and size). `new` carries only `status`, `lastUserSeq` and `runtimeName`; Clear keeps `runtimeName`. Presentation and the catalog expose `runtimeName`, `model`, `agentVersion`, `thoughtLevel`, `status` and `lastResult`, never paths or IDs; `contextLimit` is the reported context size.

## Run protocol

One process per run, started with the profile's arguments in the private directory as its process group. `AcpConnection` reads newline-delimited JSON-RPC 2.0 into an ordered inbox; output that isn't JSON-RPC fails the run. The client advertises no `fs` or `terminal` capability and answers any agent request other than `session/request_permission` with "Method not found".

1. `initialize` with protocol version 1; another version fails the run.
2. `session/new` (or `session/resume` with the recorded ID) with the private cwd, one HTTP MCP server `foxwarm` carrying the run's bearer, and the profile's `_meta` with the committed instruction snapshot. The agent's session ID is checkpointed when created.
3. The run waits until this run's credential has fetched `tools/list` (`ExternalRuntimeRun.ToolsListed`), because agents report MCP load failures only in their logs. If the profile has a tool budget and the list exceeds it, the run fails before submission rather than let the agent drop tools silently.
4. The frontier is recorded, then one `session/prompt` carries the new input. Text blocks pass through the profile's prompt escape.
5. Updates: message and thought chunks become the draft; a Foxwarm tool call commits the text before it (Foxwarm writes the call and result rows itself); `usage_update` and configuration updates are observed.

Every failure before step 4 restores the previous checkpoint. After submission the input outcome is unknown and is never replayed: a JSON-RPC error, `cancelled`, an agent exit without a result and a profile-detected failed turn interrupt the Session with the partial text kept.

Native tools: a permission request for a non-Foxwarm tool is answered with a reject option; a native tool that reaches `completed`, or never reaches a final status before the result, is recorded as a model-invisible `native_tool` observation, the turn is cancelled and the run fails. Failed native calls are recorded and the turn continues.

Approvals of an ACP Session expire before the profile's tool-call timeout (`AcpRuntimeConfiguration.ApprovalLimitSeconds`), because the agent abandons a call that waits longer.

## Antigravity profile

Launch: `agy acp --gemini-dir <home> --app-data-dir agy --disable-telemetry --agent foxwarm`, with `<home>` = `state/acp-runtime/<name>/home`. Before each run the profile writes, if changed, the fixed custom agent, the guard hook and an empty `mcp_config.json`; other files in the home belong to agy and the operator.

Native tools are removed in four layers: the custom agent (`excludeDefaultComponents: true`, `tools: []`, `inheritMcp: true`) declares only MCP tools, so native tools are unknown to the model; a PreToolUse hook that denies every tool not named `mcp_foxwarm_*` (it always prints a decision, since agy treats a failing hook as allow); the permission policy above; and the driver's observation.

- `_meta.antigravity.systemPrompt.append` carries the instruction snapshot; agy replaces it on resume. `eagerMcpServers: ["foxwarm"]` declares the Foxwarm tools directly instead of behind agy's lazy `call_mcp_tool`.
- A failed model call arrives as a final line starting with `⚠` and an `end_turn` result without usage; the profile turns it into a failed turn.
- A leading `/` would expand an agy command; the profile prefixes U+200B. Commands later in a message are not escaped.
- agy declares about 60 KB of MCP tool source and drops the rest; the profile budget is 48,000 bytes of `tools/list` result. agy's MCP `tools/call` timeout is three minutes, so approvals are capped at 165 seconds.
- Sign-in required (`-32000`) fails the run with the login command for the runtime's home.
- agy adds its own low-priority notice about stopped subagents to a resumed context; Foxwarm doesn't control that text.

## Tests and qualification

`AcpRuntimeTests` drive the real Main, runtime MCP bridge and tool executor against a relay child whose stdio a test plays as the agent: one committed effect, resume with only new input and a new bearer, Clear, sign-in and missing-tools failures before submission, native-tool rejection and interruption, failed-turn detection and Continue without replay, Stop revocation, removed configuration, the tool budget, the approval cap, the guard script, configuration and authority validation.

`packages/webui/test/mainHostAcpAgy.e2e.mjs` is the manual qualification of a real agy release against a scripted model gateway and an owned Main (no Google account). Run it when agy changes; it downloads and checksum-verifies the current release unless `FOXWARM_AGY_EXECUTABLE` is set. Qualified: agy 1.5.26.

## Open Questions

- **Unconfirmed:** further ACP profiles, and whether the protocol's `fs`/`terminal` client capabilities should ever be offered.
- **Unconfirmed:** non-Linux hosts and hosting the agent on a Node.
