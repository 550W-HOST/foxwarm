# Unit: Outbound MCP client

Files: `dotnet/Foxwarm/McpClient.Connections.cs`, `dotnet/Foxwarm/McpClient.External.cs`, `dotnet/Foxwarm/McpClient.ExternalResults.cs`, `dotnet/Foxwarm/McpClient.cs`, `dotnet/Foxwarm/McpClient.Authorizations.cs`, `dotnet/Foxwarm/McpClient.Setup.cs`, `dotnet/Foxwarm/McpConfiguration.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.SetupMcp.cs`
Secondary files: `dotnet/Foxwarm.Tests/Mcp/McpServerSummaryTests.cs`, `dotnet/Foxwarm.Tests/Mcp/McpSetupTests.cs`, `packages/webui/test/mainHostSetupMcp.e2e.mjs`, `dotnet/Foxwarm.Tests/Mcp/OutboundMcpFixture.cs`, `dotnet/Foxwarm.Tests/Mcp/OutboundMcpLifecycleTests.cs`, `dotnet/Foxwarm.Tests/Mcp/OutboundMcpResultsTests.cs`, `dotnet/Foxwarm.Tests/Mcp/Fixtures/outbound-peer.mjs`, `packages/webui/test/mainHostMcp.e2e.mjs`, `packages/webui/test/mainHostMcp.peer.mjs`

## Purpose

Loads configured outbound MCP servers, maintains official SDK clients/transports, and supplies discovery and calls to the unified tool registry. The separately owned [inbound service](./dotnet-inbound-mcp.md) uses explicit external list/call seams; ordinary calls do not enable reception. [Explicit Session notifications](./dotnet-mcp-notifications.md) reuse the same caller binding.

## Stable methods and callers

- `McpConfiguration.Get`, `Snapshot`, `UpdateAsync`, `ReplaceAsync` and `RemoveAsync` own validated, persist-before-publish live server configuration; all changes run in one mutation lane (`MutateAsync`); `McpClient.Summaries` builds the [redacted summaries](#d-mcp-safe-summary). Manual file edits are startup-only.
- `McpClient.ListToolsAsync` and `CallAsync` accept the actual trusted Session owner and its captured connection generation from `UnifiedTools`/`ToolRegistry`; nested ToolScript uses the same Session executor. List/call admission requires that trusted Session owner or a verified external context; there is no unowned HTTP connection mode.
- `WithClientAsync`, `ConnectEntryAsync`, and `ObserveDisconnectAsync` acquire/release pooled bindings for every connection, fence late initialization, and remove disconnected clients. `MatchesConfiguration` rechecks the live configuration at acquisition and publication, including concurrent publication before the mutation hook runs.
- `InvalidateServer` runs after committed managed configuration changes; `InvalidateOwner` advances the exact owner's connection generation during real identity move/deletion. `BeginShutdown`, `DrainAsync`, and `DisposeAsync` fence new calls and drain admitted operations, initializers, disposal, and disconnect observers.
- `NormalizeResult`, `PlainText`, and `NormalizeImages` apply [Source MCP normalization](#d-mcp-source-normalization) at this source boundary, before the ordinary tool/history or native ToolScript projections.
- `AuthorizationServer`, `Authorizations`, `SetAuthorizationAsync`, and `UpdateConfigurationAsync` supply safe administrator account status/settings. Configuration publication hooks run in the existing serialized mutation lane, after durable publication. OAuth rejects stdio/static Authorization conflicts; configuration uses private temporary files through the existing atomic writer.
- `McpConfiguration.Get` returns a server with `${secret:NAME}` references resolved, or throws a safe unavailable-secret error; `Snapshot` keeps the configured text for Setup and summaries. OAuth compares resolved settings and records the configured URL in grants; see [secret references and redaction](../threads/secret-references-and-redaction.md#references-and-failure).
- `FenceServer` closes all affected named-server bindings after an account-generation change. [Instance-shared OAuth](./dotnet-mcp-oauth.md) injects resource authentication and result/error guards without changing trusted caller ownership or same-grant SDK Session state. Shared initialization uses an independent bounded guard so a cancelled first waiter cannot remove protection from errors published to surviving leases.

## Connection and cancellation contract

Internal HTTP/SSE/auto bindings belong to one in-process Session owner/lifetime, generation, named server, and configuration. Different Sessions never share a stateful peer Session. No model argument, fabricated principal, or persisted peer-session record supplies this identity. The owner's ordinary mutation admission protects acquisition against current identity/deletion claims; SDK initialization remains independently cancellable rather than holding the mutation lease for a network round trip.

Stdio starts from the pinned Core SDK's platform-aware safe environment, excludes shell-function values, and overlays explicit server `env` with full environment inheritance disabled. The Windows safe set includes profile/application/temp/system variables; the managed SDK also supplies PATHEXT for Windows executable discovery. It does not forward unrelated Main credentials. Stdio retains the process key of server, command, args, env, cwd, and stderr. Token/header/timeout-only changes do not restart its process. A changed/disabled stdio configuration removes the prior binding from new acquisition: established active calls may finish using their captured process, while idle processes and unpublished initialization are closed. The existing 60-second internal idle cleanup remains stdio-only. All ordinary HTTP caller bindings use the Source 15-minute idle lifetime; enabled reception replaces idle collection with its standard ping.

HTTP and legacy SSE cap each decoded event or ordinary body at 64 MiB to accommodate inline tool media; errors allow 1 MiB. A long-lived GET resets its allowance at each SSE blank line (CR, LF or CRLF), rather than exhausting a lifetime quota. Discovery stops after 128 pages or 8,192 tools, at a repeated cursor, or above 32 MiB of descriptors and cursors: individual page and RPC limits do not bound retained discovery results. Discovery measures each descriptor using the SDK’s `Tool` JSON metadata, including in NativeAOT builds.

The pinned official Core SDK owns transport initialization/fallback and stateful HTTP session termination through `OwnsSession`; there is no custom outbound HTTP DELETE. A failed already-sent tool call is not retried through another transport. Discovery retains the Source SDK default 60-second deadline for each tools/list request, independently of the configured tool-call timeout; a timed-out page is not retried. Broad `search_tools` additionally applies its shared [concurrent search deadline](./tools-registry.md#d-tools-unified-discovery). Request cancellation uses the SDK token/API boundary. The existing bounded, typed stdio cancellation notification remains because a token-only timeout did not reliably notify the official peer with this SDK; it cannot undo completed peer effects. Cancelling one HTTP request does not close a binding while another lease remains active; a cancelled last lease may close its idle binding. Configuration/owner invalidation cancels the affected HTTP lifetime, and a late connection cannot be published after invalidation.

Secrets, including the URL parts that [summaries redact](#d-mcp-safe-summary), are redacted using the exact configuration which supplied a connection's credentials, including failures after a concurrent configuration change. Internal MCP discovery/execution remains subject to the ordinary unified authorization boundary.

`ListExternalToolsAsync`, `CallExternalAsync` and `ReleaseExternalAsync` use the real verified external context rather than an internal Session. Their HTTP/SSE/auto keys are separate from internal keys; stdio keeps its existing process-key semantics. Disposal awaits selected live/retiring bindings. External calls keep raw content, structured content, media, metadata and error flags, without internal normalization. `ValidateExternalResult` validates only the frozen Source-known protocol fields before returning the untouched raw result: discriminator-selected public SDK subtypes supply field parsing, with validation-only copies for Source base64/resource-union compatibility and explicit null/shape checks. Source-valid Base64 (including omitted padding and nonzero unused pad bits) is decoded/re-encoded only in the discarded SDK validation copy, never in returned media. Opaque extensions are not SDK control fields; malformed downstream results become bounded uncertain-outcome inbound errors, never a replay. Exact known-credential validation runs while the existing OAuth operation scope still retains refreshed/retired credentials: unsafe descriptors are omitted whole, binary media is not scanned as text, and unsafe post-effect output is withheld without retry. Ordinary internal OAuth result guards remain unchanged.

## Design decisions

### D-mcp-source-normalization

Normalize internal results immediately after MCP invocation: remove plain JSON duplicates of structured data and unwrap structured-only or safe single-text results. Internal callers, including ToolScript, receive the real result fields without an added output wrapper. Preserve errors, explanatory/block metadata and multimodal information; raw external passthrough keeps wire compatibility. No dispatch layer reparses or independently unwraps MCP output.

### D-mcp-safe-summary

Model/admin summaries expose configuration shape, names, and counts, never token/header/env values or command argument content.

[2026-11-06] The maintained C# `list_mcp_servers` summary keeps the URL scheme, host, port and path but drops user info and fragment and replaces each query value (or bare query item) with `REDACTED`; an unparseable URL becomes `REDACTED`. Path-embedded credentials are not detected. The administrator OAuth status API keeps the configured URL. Error redaction (`McpConfiguration.Redact`) treats full userinfo, passwords, username-only credentials, query values or bare items, and fragments as secrets, matching original and unescaped spellings and either hexadecimal case in percent escapes. When a password is present, its username is treated as an identifier unless it appears in the full userinfo.

### D-mcp-setup-editing

[2026-11-27, user decision] WebUI Setup's **MCP** tab ([Setup view](./webui-setup-view.md#d-setup-tab-layout)) manages outbound servers through administrator-only routes in `WebUIChannel.SetupMcp.cs`.

- **View.** `McpClient.SetupView` returns the form-owned fields (`SetupFields`: transport, url, command, args, env, cwd, headers, token, timeoutSeconds, enable) as stored, except literal credentials, classified exactly as the redactor classifies mcp.json sink fields (`InstanceSecrets.Literals` over `SecretSinks.McpServer`). Each becomes a placeholder `{hidden: field, key?|index?}`; a URL carrying credentials is hidden whole. `${secret:NAME}` references are shown. `oauth` is reduced to scope, client ID and whether a client secret is set.
- **Save.** `PUT` replaces the server's form-owned fields as a whole through `ReplaceServerAsync` → `McpConfiguration.ReplaceAsync`; other stored fields (`oauth`, `description`, `stderr`) are kept. Inside the lane, the definition callback first compares `Revision` (SHA-256 of the stored server JSON, or `absent`) with the revision the edit started from and refuses with `409` on a mismatch, then `FromSetupView` restores each placeholder from that same stored definition at its original location. A placeholder can't move into another field, and one whose original is gone is refused. Validation, persistence and live apply are `Normalize`, the atomic writer and the existing publication hook (`Published`: OAuth state follows a changed URL, OAuth settings or enablement; the server's bindings close). Every other change of that server, including `mcp_config`/`ctl mcp`, changes its revision.
- **Delete.** `RemoveServerAsync` → `McpConfiguration.RemoveAsync` in the same lane with the same revision check, then clears the server's stored OAuth record (`ConfigurationChanged(name, clearGrant: true)`) and closes its bindings. `mcp_config` and `ctl mcp` have no delete.
- **Status.** The last observed outcome per server (time, OK or the safe error, tool count) lives in process memory only. It is recorded by a Session's discovery (`ListToolsAsync` without an external context) and by `ProbeAsync`, and only while the stored definition still has the revision the outcome was obtained with; a committed change of the server forgets it. `ProbeAsync` is the administrator check: one unpooled connection through `ConnectAsync` and the OAuth guard, without notification capability, that pages `tools/list` and closes, bounded at 20 seconds. Loading the tab never connects; Setup checks only on an explicit Check, after a save that leaves the server enabled, and on enabling.
- Route errors: validation messages are returned as written; other failures pass `McpConfiguration.Redact`.

### D-mcp-unified-tools

[2026-08-18] MCP discovery and invocation use only `search_tools` and `call_tool`. Dedicated runtime wrappers are removed rather than retained as callable aliases; configuration and safe server summaries remain separate hidden builtins.

### D-mcp-http-header-precedence

For HTTP transports, the token is a default Bearer Authorization header and explicit custom headers apply afterward. Authorization matching is case-insensitive, so a custom authorization header in any casing always overrides the generated default. Stdio ignores HTTP token/header fields and excludes them from its process-pool signature.

### D-mcp-tool-call-timeout

[2026-08-19] A server may persist one optional `timeoutSeconds` override for MCP tool calls only. The runtime passes the converted millisecond value through the official SDK `RequestOptions`; it does not add a competing timer, change connection/listing timeouts, retry, reset on progress, or invalidate a pooled stdio connection solely because a request times out. Zero is a write-new clearing operation and omission keeps SDK behavior.

## Tests

`OutboundMcpEnvironmentTests` exercises the actual stdio peer for safe defaults, explicit overlay, shell-function exclusion and unrelated credential isolation on the executing platform; Linux execution does not qualify Windows process startup.

`McpSetupTests` checks the Setup view's placeholders and references, exact restoration (including a renamed variable), refusal of moved or vanished placeholders and unknown fields, and that refused replacements and removals change nothing.

`McpServerSummaryTests` checks that server summaries omit URL, header, token, env and argument credentials, and that error redaction covers URL credentials.

`OutboundMcpDiscoveryTests` qualifies the real 60-second discovery boundary against a delayed official SDK peer, subsequent discovery, no hidden retries/effects, and independence from the tool-call override. It also checks that a hung server ends at the broad-search deadline as a warning while a healthy server's tools are still returned.

`OutboundMcpLifecycleTests` uses official JavaScript SDK peers for stdio reuse, stateful initialize fallback, owner-scoped HTTP discovery/call/native Monty reuse and isolation, concurrent/single cancellation, real configuration/move/deletion/shutdown hooks, invalidated initialization, SSE, and auto initialization cleanup without effect replay.

`OutboundSdkPeer` preserves official response routing before its raw-result serialization override; malformed metadata must reach the correlated response instead of changing the transport's response classification. The ordinary inbound malformed-result regression qualifies this path with the real official C# client.

`OutboundMcpResultsTests` uses those peers plus an official C# SDK ASP.NET stateless/discover peer. Default SDK result metadata is preserved; an explicit official outgoing-message filter also qualifies metadata-free scalar/null/array structured results. Tests pass real values through the Session executor, native Monty, ordinary turn pairing, JSON/Archive persistence, image references/provider projection, and compaction previews. Audio and binary resource content remain result data, without playback or decoding.

`mainHostMcp.e2e.mjs` exercises the original App and actual HTTP Main through disposable SDK peers and a synthetic provider, including paired result forms, stdio process-key changes with active calls, real Stop, four HTTP/SSE/auto placements, control receipts, clean restart, Archive rows, and owned process cleanup. Existing authorization, image, ToolScript, and owner lifecycle regressions remain relevant.
