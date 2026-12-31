# Thread: Tool discovery, authorization, local effects, and remote capabilities

## Producer to consumer path

```text
Model response / ToolScript host call / MCP or Node definition
  -> ToolRegistry + UnifiedTools schema
  -> ToolAuthorizationAuthority/Evaluation
  -> SessionToolExecutor
  -> local file/workspace/exec, Session save operation, MCP client, or remote Node transport
  -> ToolOutputGuard/ToolResponseFormatting
  -> model turn + WebUI tool timeline
```

- **Producer:** provider adapters, MCP discovery, Main builtins, and shared Node capabilities contribute definitions; `UnifiedToolDefinitions` normalizes names/schema/limits.
- **Owner:** `ToolRegistry` resolves concrete definitions; `ToolAuthorizationEvaluation` owns allow/deny/path-scope decision; `SessionToolExecutor` owns execution context and result lifecycle; local units own effects only after authorization.
- **Durable boundary:** Session-changing tools call `SessionManager`/`SessionSaveLane`; files/workspace write through `FileToolCore`/`WorkspaceTools`; exec lifecycle lives in `LocalExecManager`; file delivery/image references use their stores; ToolScript uses `ToolScriptRunStore`; MCP/Node effects remain external transport boundaries.
- **Consumers:** model adapters receive bounded tool results; WebUI timeline renders status/output; Session owner finalizes canonical tool messages through the model/turn save path.

## Authorization and effect ordering

Definition discovery is not authorization. Invalid/ambiguous rules fail closed; remote capability presence does not grant local permission or bypass path/cwd policy. `ToolOutputGuard`, `BoundedTextExcerpt`, confirmation types, and truncation protect observable result size and sensitive handoff/file delivery paths. A tool result must identify accepted/committed/failed state accurately; accepted best-effort queue admission is not durable completion.

## Local file/exec boundary

`MainNativePaths` resolves roots; `FileToolCore`/`WorkspaceTools` enforce bounded reads/writes/patches; `LocalExecManager` owns cwd/env/process/parallel/persistent exec; `FileDeliveryDefinitions` produces authenticated deployment-relative delivery. Retry-safe write refs and post-effect ambiguity are preserved rather than guessed away.

### D-exec-placement-record

**User-approved (2026-11-06).** Session exec records where it actually ran as audit/display evidence. The Archive schema, older rows and Session cwd authority are unchanged; there is no backfill.

- A model exec `functionResponse` carries `__meta.exec`; a nested ToolScript exec subcall carries the same object as `exec`. Fields: `nodeId`, initial effective `cwd`, `cwdSource` (`explicit`, `session`, `default` or `unknown`), and when known `sessionCwd` (the Session cwd Main supplied or forwarded), `finalCwd`, `execId` and `logPath` (linking the native sidecars), and how the command ended: `state` (`completed`, `stopped` on request, `background` once it left the foreground), `exitCode`, `outputTruncated` when the log holds more than the result, and `omittedLines` when those lines were counted (not for a log that still grows). These are for display; a Node or history without them shows no exit code, and none is read from the text. Model request projection removes `__meta`; a missing object means unknown.
- Main native and Provider exec build it from their own start records. A Node reports `__foxwarmExecPlacement` only when Main sets `execPlacement` in the exec frame after the Node advertises `features.execPlacement`, so an older Main never exposes the field to a model. Main parses its bounded shape and strips it from every result; it is never cwd, path or control authority.
- Without a valid report (older or TypeScript CLI, Shell HTTP) the record is `cwdSource:"unknown"` with the Node and forwarded Session cwd. Only the [.NET CLI](../units/dotnet-cli-node.md#persistent-session-exec) reports; the TypeScript CLI is unchanged by explicit scope.

### D-tool-effect-record

**User-approved (2026-11-09).** Every resolved call records what it resolved to, where, and which rules decided it, so an audit view can answer who ran what on which Node with which effect. Like the exec record, this is audit/display evidence, never routing, cwd or policy authority; older rows stay unknown and are not backfilled from guesses.

- A model `functionResponse` carries `__meta.target`, and a ToolScript subcall carries `target`: `source`, `name`, `node` (the resolved execution Node), and when present `server` and `invocationName`. It is present on denials and other failures whenever the call resolved; an unresolved call has none.
- `target.rules` lists the deciding rule of each generic policy layer as `{layer, id, effect}`: `layer` is `global` or `agent:<name>`, `id` is the rule ID or `defaultAction`, and `effect` is `allow`, `ask` or `deny`. It is taken from the assessment of the call's own dispatch gate, the same one approval records name.
- The [activity index](../units/activity-index.md) derives System › Activity from these records; unattended ToolScript and inbound MCP calls, which have no Session tool row, are recorded there directly.
- WebUI input (messages and dock answers) records its sender on the committed user row as `__meta.sender`: `{kind:"administrator", accountId?}`, `{kind:"identity", id}` or `{kind:"account", accountId}` for a non-administrator [Cloud account](../units/hosted-accounts.md). The sender kind distinguishes administrator authority when answering secret questions. The [turn initiator](../units/activity-index.md#row-contents) keeps a WebUI account's ID and public display name under the existing `administrator` or `user` kind. This audit evidence is administrator-only: scoped history, continuous history, WebSocket and compatibility SSE payloads remove it through `InputSender.Without`, which clones rather than altering shared payloads. Model requests never carry message `__meta`; because recall, `view_session`, ToolScript results and compaction input can copy stored rows into tool output, those projections also strip `__meta.sender` and `__meta.initiator` (`InputSender.Strip`).
- Each tool response records the turn's initiator as `__meta.initiator` and its `target` carries the `action` argument and a masked argument summary; see the [activity index](../units/activity-index.md).

## Outbound MCP values and trusted control

The [outbound MCP client](../units/mcp.md) receives an actual trusted Session owner from unified discovery/execution, including nested ToolScript. Its SDK bindings are transient connection authority, not Session history or a model-supplied caller identity. Real configuration changes, identity moves, deletion, and host shutdown invalidate their corresponding lifetimes.

`McpClient.CallAsync`, `ToolRegistry.ExecuteAsync`, `TurnToolExecution.Response`, `ITurnToolExecutor`, and ToolScript's `CallTool` carry JSON values, including arrays, scalars, and null. MCP [Source normalization](../units/mcp.md#d-mcp-source-normalization) happens once at that boundary. Native ToolScript receives the source value without an invented `output` wrapper; ordinary model history retains objects/arrays and wraps only scalar/null values for the established model projection. Image extraction/reference hydration and normal text truncation still apply; completed audio/binary resource content is retained as data.

`TurnToolReceipt` remains a separately typed trusted executor result. Untrusted MCP result fields do not create send/task/wait receipts, mutate caller identity, supply local resolved paths, or trigger a control operation. Provider output formatting is a history projection; it does not replace the source value or perform MCP normalization.

## Known secret values

Before the output guard, `ToolRegistry.ExecuteAsync` masks known secret values in every dispatched result, and writer tools reject markers of masked values. Master `exec` drops inherited variables equal to a known value. [Secret references and redaction](./secret-references-and-redaction.md) owns these rules.

## Structured output guard

The governing [two-stage output policy](../units/tools-registry.md#d-tools-structured-output-guard) preserves structured siblings when an oversized `output` field can be shortened on its own. `ToolRegistry.ExecuteAsync` bypasses model projection for native programmatic consumers and sends ordinary results through `ToolOutputGuard.GuardAsync`. Stage A measures the structured value of top-level `output`, saves that complete value when it exceeds 40,000 characters, and replaces only that field plus guard locator metadata. Stage B measures the resulting complete presentation; if it still exceeds 40,000 characters, it saves the original unshortened formatted response and returns a summary with the established small-metadata projection. Recognized image carriers remain outside both text stages and saved text. Outer ToolScript uses its trusted literal-section presentation; native nested values retain their source data.

`SessionToolExecutor.SaveToolOutputAsync` supplies Session-aware storage through the existing Main or Node file paths. Remote results prefer their resolved execution Node when it advertises both file read and write. An online execution Node without those capabilities uses Main spooling only after Main read authorization succeeds; policy denial, unavailable policy, offline state and storage errors do not trigger a general destination fallback. Main-produced results stay on Main when its saved path is readable; an ordinary read denial selects only the current/bound Session Node, whose read/write policy is checked before storage. Unavailable policy does not select another destination. If guard storage observes exhausted policy-read attempts, the executor retains its existing fatal-current-turn signal separately from the completed tool result; later batch slots remain skipped and settlement ends the turn even if policy recovers. Provider guard saves reuse the ordinary target file operations with the Session cwd captured at save time for that exact selected Node. Their relative locators identify that cwd, or the Node default when unset; they do not require the caller to select a Node. Existing resident transfers retain their absolute-path receipts. A save failure reports a separate guard diagnostic, preserves the original tool success/error classification, and supplies no successful full-output locator.

## Ordinary external MCP entry

[Inbound MCP](../units/dotnet-inbound-mcp.md) uses verified Main-owned external contexts and concrete external-default-deny facts, not the internal Session executor or result formatter. Its five wrappers resolve real outbound MCP, bounded Session operations, existing pairing and compatible CLI external-owner effects. Strict external Session admission remains separate from ordinary best-effort WebUI input. [Explicit Session notifications/replies](../units/dotnet-mcp-notifications.md) add a separately enabled receiver and registered temporary text-only destination, without changing the external wrappers or CLI authority.

## Canonical units and tests

- [Unified tools](../units/tools-registry.md)
- [Authorization](../units/tool-authorization.md)
- [Managed browser host](../units/browser-host.md)
- [Local I/O](../units/tools-local-io.md)
- [MCP](../units/mcp.md)
- [Remote Node compatibility](./remote-node-compatibility.md)
- Main-local tools, authorization effects/path scope, exec, file-delivery, patch, output, and handoff-confirmation tests.
