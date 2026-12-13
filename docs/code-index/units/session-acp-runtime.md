# Unit: ACP Session runtime

Files: `dotnet/Foxwarm/Sessions/External/AcpRuntimeConfiguration.cs`, `dotnet/Foxwarm/Sessions/External/AcpProfile.cs`, `dotnet/Foxwarm/Sessions/External/AntigravityProfile.cs`, `dotnet/Foxwarm/Sessions/External/ClaudeProfile.cs`, `dotnet/Foxwarm/Sessions/External/AcpConnection.cs`, `dotnet/Foxwarm/Sessions/External/AcpSessionDriver.cs`, `dotnet/Foxwarm.Tests/Sessions/AcpRuntimeFixture.cs`, `dotnet/Foxwarm.Tests/Mcp/Fixtures/acp-peer-relay.mjs`, `packages/webui/test/mainHostAcpAgy.e2e.mjs`, `packages/webui/test/mainHostAcpClaude.e2e.mjs`

## Goals and decisions

- **User goal:** run an external agent that speaks the Agent Client Protocol (ACP) as the model loop of a Foxwarm Session, starting with the Google Antigravity CLI (`agy`), with the agent's own login and model and Foxwarm's tools and authorization.
- **User-confirmed:** the selection is `runtime: "<configured name>"`, persisted as `runtime: "acp"` plus `runtimeName`. The creation parameter is a string with a static description. One agent home per configured runtime, signed in once by the operator and shared by its Sessions. Native agent tools are removed in four layers (see Antigravity profile). Conditional memory matches the configured name. The observed default model is shown. Approvals are capped below the agent's MCP call timeout. Clear starts a new context and keeps the agent's stored data. A leading slash is escaped; commands in the middle of a message are accepted. The agent version is recorded, not pinned. Real-agent qualification is a manual script.
- **User-confirmed (Claude Code):** Claude Code is the built-in `claude-code` runtime with the `claude` profile on the claude-agent-acp adapter, replacing the earlier stream-JSON CLI driver. Unlike configured runtimes it uses the account's own Claude Code configuration and login, the adapter is operator-installed and pinned to the exact qualified release (no override), the bundled CLI cannot be replaced, and `claudeCode.adapter` replaces the CLI-wrapper contract of `claudeCode.executable`.

This unit extends the [external Session runtime](./session-claude-runtime.md): the checkpoint, input frontier, Continue, exact-run credential, `/runtime/mcp` bridge, `ExternalRuntimeToolSupport` and lifecycle owners are shared. Only the ACP wire mapping, configuration and agent profiles are here.

## Configuration and selection

`claudeCode: {adapter, credentialLifetimeSeconds}` configures the built-in `claude-code` runtime, which exists without configuration (`adapter` defaults to `claude-agent-acp` on PATH). A legacy `claudeCode.executable` is accepted at load: absent or `claude` is ignored, any other value (a wrapper of the CLI) keeps the runtime unavailable with a reason that names `claudeCode.adapter`; configuration is never rewritten. `acpRuntimes.<name>` in the startup configuration names a further runtime: `profile` (required; `antigravity`), optional `label`, `executable` (default from the profile) and `credentialLifetimeSeconds` (1–86400, default 3600). Names match `^[a-z][a-z0-9-]{0,31}$` and cannot be `foxwarm`, `claude-code` or `acp`. Configuration validation rejects unknown keys and profiles at load. Profiles are compiled in; configuration never supplies arguments or environment.

`ExternalRuntimeState.ValidateSelection` checks the shape of a selection; `CreateNamedLockedAsync` rejects a name that isn't configured, listing the configured names. Whether a Session is ACP never depends on configuration: the authority stores the kind, and a removed configuration fails the next run before checkpoint mutation, so Continue resubmits the kept input after the configuration is restored.

`GET /api/setup/status` reports `capabilities.acpRuntimes: [{name, label, available, reason}]` for configured runtimes and `capabilities.claudeCode` for the built-in one, from the same launcher check the driver repeats before each run (Linux, the runtime MCP listener, `setsid`, the launcher's execute access). It never runs the agent or reads its account.

## Checkpoint

The version-2 checkpoint of an `acp` Session holds `runtimeName`, `contextId` (a Foxwarm UUID naming the private directory: `state/acp-runtime/<name>/sessions/<contextId>`, or `state/claude-runtime/<contextId>` for Claude Code), the agent-assigned `sessionId`, `cwd`, `agentVersion` (`initialize.agentInfo.version`), Claude Code's `cliVersion` and `authMethod`, observed `model` and `thoughtLevel`, the input frontier and `lastResult` (stop reason, usage, context used and size, and the agent's last reported `cost`). `new` carries only `status`, `lastUserSeq` and `runtimeName`; Clear keeps `runtimeName`. Presentation and the catalog expose `runtimeName`, `model`, `authMethod`, `agentVersion`, `cliVersion`, `thoughtLevel`, `status` and `lastResult`, never paths or IDs; `contextLimit` is the reported context size.

## Run protocol

Before the process starts, the run adopts the Session's Node as a native attempt does ([adoption boundary](../behaviors/models-and-requests.md#switching-takes-effect-at-an-adoption-boundary)) and reads its input. If the Node differs from `meta.lastRuntimeNode`, one `session-settings-changed` notice row with `oldNode`/`newNode` is appended and becomes part of the input. The first run of a context only sets the baseline: Clear drops it, and a new context learns its Node from its opening `currentNode` tag. A Node the agent selects with its own `ctl node select` moves the baseline silently, since the agent saw that result; a later change made elsewhere is announced. A notice alone isn't input: it accompanies the Continue text, or waits for the next input. Working directory changes aren't announced, as for native Sessions.

One process per run, started with the profile's arguments in the private directory as its process group. `AcpConnection` reads newline-delimited JSON-RPC 2.0 into an ordered inbox; output that isn't JSON-RPC fails the run. The client advertises no `fs` or `terminal` capability and answers any agent request other than `session/request_permission` with "Method not found".

1. `initialize` with protocol version 1; another version fails the run, and so does an agent release other than the profile's qualified one, with its install command.
2. `session/new` (or `session/resume` with the recorded ID) with the private cwd, one HTTP MCP server `foxwarm` carrying the run's bearer, the profile's `_meta` with the committed instruction snapshot and its `configOptions`. The agent's session ID is checkpointed when created.
3. The run waits until this run's credential has fetched `tools/list` (`ExternalRuntimeRun.ToolsListed`), because agents report MCP load failures only in their logs. If the profile has a tool budget and the list exceeds it, the run fails before submission rather than let the agent drop tools silently.
4. The frontier is recorded, then one `session/prompt` carries the user rows after the frontier, any Node notice included. Text blocks pass through the profile's prompt escape.
5. Updates: message and thought chunks become the draft, except chunks the profile marks as the agent's own notices; a Foxwarm tool call commits the text before it (Foxwarm writes the call and result rows itself); `usage_update` and configuration updates are observed. Extension notifications go to the profile. A profile that requires a tool-surface report (Claude Code's init) admits Foxwarm tool calls only after the report is accepted, and fails the run on model output or a refused call before it; a refused call also fails a turn whose result follows with no further output. The report arrives on stdio and tool calls over HTTP, so nothing orders them: a call that reaches Foxwarm first waits, outside the run lane, until the report is accepted or `AcpSessionDriver.ToolSurfaceWait` (10 seconds) passes, and is refused with an error result only then. Claude Code sends the report before its first model request, so a real call follows it by at least a model round trip.

Known limitation: Foxwarm writes a tool call's rows when the HTTP call runs, while the text before it is committed when the driver reads the call's `tool_call` update on stdio. If the HTTP call overtakes stdio output still in transit, the preamble lands after the call's result in history. It affects display order only, and needs the agent's stdio output to lag behind its own HTTP call; Claude Code and agy stream a call before they make it.

Every failure before step 4 restores the previous checkpoint. After submission the input outcome is unknown and is never replayed: a JSON-RPC error, `cancelled`, an agent exit without a result and a profile-detected failed turn interrupt the Session with the partial text kept.

When the prompt fails with a JSON-RPC error, the last message the profile marks as a possible copy of that error is removed from the partial text.

Native tools are recognized by the profile's tool name (Claude Code: `_meta.claudeCode.toolName`). A permission request for a non-Foxwarm tool is answered with a reject option; a native tool that reaches `completed`, or never reaches a final status before the result, is recorded as a model-invisible `native_tool` observation, the turn is cancelled and the run fails. Failed native calls are recorded and the turn continues.

Approvals of an ACP Session expire before the profile's tool-call timeout (`AcpRuntimeConfiguration.ApprovalLimitSeconds`), because the agent abandons a call that waits longer.

## Antigravity profile

Launch: `agy acp --gemini-dir <home> --app-data-dir agy --disable-telemetry --agent foxwarm`, with `<home>` = `state/acp-runtime/<name>/home`. Before each run the profile writes, if changed, the fixed custom agent, the guard hook and an empty `mcp_config.json`; other files in the home belong to agy and the operator.

Native tools are removed in four layers: the custom agent (`excludeDefaultComponents: true`, `tools: []`, `inheritMcp: true`) declares only MCP tools, so native tools are unknown to the model; a PreToolUse hook that denies every tool not named `mcp_foxwarm_*` (it always prints a decision, since agy treats a failing hook as allow); the permission policy above; and the driver's observation.

- `_meta.antigravity.systemPrompt.append` carries the instruction snapshot; agy replaces it on resume. `eagerMcpServers: ["foxwarm"]` declares the Foxwarm tools directly instead of behind agy's lazy `call_mcp_tool`.
- A failed model call arrives as a final line starting with `⚠` and an `end_turn` result without usage; the profile turns it into a failed turn.
- A leading `/` would expand an agy command; the profile prefixes U+200B. Commands later in a message are not escaped.
- agy declares about 60 KB of MCP tool source and drops the rest; the profile budget is 48,000 bytes of `tools/list` result. agy's MCP `tools/call` timeout is three minutes, so approvals are capped at 165 seconds.
- Sign-in required (`-32000`) fails the run with the login command for the runtime's home.
- Images in Foxwarm tool results (MCP `image` content, base64) reach the model only up to 10,240 decoded bytes: agy inlines a smaller image as `inlineData` in the function response and replaces a larger one with `[Resource offloaded to file://<home>/agy/brain/<id>/.system_generated/steps/<n>/media_0.<ext>]`, which only its native `read_file` could open. The limit is agy's `tool-output-max-bytes` experiment flag, not a setting; embedded `resource` blobs and agy's `read_resource` behave the same, and `resource_link` content is dropped. Images in `session/prompt` input are inlined at full size. Measured with agy 1.5.30.
- agy adds its own low-priority notice about stopped subagents to a resumed context; Foxwarm doesn't control that text.

## Claude Code profile

Built in as runtime `claude-code`; the profile is not selectable through `acpRuntimes`. The launcher runs with no arguments in `state/claude-runtime/<contextId>` (the location the earlier driver used, so migrated contexts keep their directory and transcript), with `CLAUDE_CODE_EXECUTABLE` removed from its environment so the bundled CLI runs. The account's own Claude Code configuration and login are used; there is no Foxwarm-owned home.

- Pin: `initialize.agentInfo.version` must equal `ClaudeProfile.AdapterVersion` (0.115.1, bundling Claude Code 2.1.337); otherwise the run fails before a context opens, with `npm install -g @agentclientprotocol/claude-agent-acp@<version>`, and the input is kept. Updating the pin means changing the constant and running the qualification script.
- `_meta.systemPrompt {append, snapshot: false}` renders the instructions on every request. `_meta.claudeCode.options`: `tools: []`, `settingSources: ["user"]`, `strictMcpConfig`, `allowedTools: ["mcp__foxwarm__*"]`, a settings overlay without hooks, auto memory, bundled skills or skill shell execution, `disable-slash-commands`, a fixed `title` (suppresses the title request), `allowDangerouslySkipPermissions: false` and `env.MCP_TOOL_TIMEOUT` = longest approval + 60 s. `emitRawSDKMessages` forwards Claude Code's init. `configOptions` set mode `default` on new and resume (the adapter defaults to `auto` and resumes a recorded mode).
- Init (`_claude/sdkMessage`, `system/init`) is validated as in the [trust contract](./session-claude-runtime.md#runtime-and-trust-contract): only Foxwarm tools, the one connected `foxwarm` server, mode `default`, reviewed built-in plugins. It records `model`, `cliVersion` and `authMethod`; `usage_update._meta._claude/model` updates the model. Configuration options don't name the model (`default`).
- Resume requires the transcript under `$CLAUDE_CONFIG_DIR` (or `~/.claude`)`/projects/<mangled cwd>/<sessionId>.jsonl`.
- Chunks with `_meta.claudeCode.kind` are adapter notices. Model output carries the Messages API ID (`msg_…`); a failed request's text arrives with another ID before the error and is dropped from the partial text. A gateway with other IDs loses at most the last partial message of a failed request.
- Sign-in required (`-32000`) names `<adapter> --cli auth login`, the bundled CLI's login. Other errors (`-32603` with `data.errorKind`) interrupt with the error text.
- A leading `/` is escaped with U+200B, as for agy.

## Tests and qualification

`AcpRuntimeTests` drive the real Main, runtime MCP bridge and tool executor against a relay child whose stdio a test plays as the agent: one committed effect, resume with only new input and a new bearer, Clear, sign-in and missing-tools failures before submission, native-tool rejection and interruption, failed-turn detection and Continue without replay, Stop revocation, removed configuration, the tool budget, the approval cap, the guard script, configuration and authority validation. `ClaudeRuntimeTests` play the adapter the same way (`AcpRuntimeFixture.CreateAsync(claude: true)`): launch and options, version pin, sign-in, init refusal, early tool calls, notices and error copies, transcript precondition and resume, the legacy rewrite, startup recovery and configuration.

`packages/webui/test/mainHostAcpAgy.e2e.mjs` is the manual qualification of a real agy release against a scripted model gateway and an owned Main (no Google account). Run it when agy changes; it downloads and checksum-verifies the current release unless `FOXWARM_AGY_EXECUTABLE` is set. Qualified: agy 1.5.26.

`packages/webui/test/mainHostAcpClaude.e2e.mjs` does the same for the pinned claude-agent-acp release with its bundled CLI against a scripted Messages API gateway (no Anthropic account; Claude Code's configuration directory is inside the fixture). It installs the pinned release with npm unless `FOXWARM_CLAUDE_ACP_ADAPTER` is set. Qualified: claude-agent-acp 0.115.1 with Claude Code 2.1.337.

## Open Questions

- **Unconfirmed:** further ACP profiles, and whether the protocol's `fs`/`terminal` client capabilities should ever be offered.
- **Unconfirmed:** non-Linux hosts and hosting the agent on a Node.
