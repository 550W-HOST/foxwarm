# Thread: node communication

## Overview

This thread owns the authenticated remote transport contract among the master [nodes module](../modules/dotnet-nodes.md), full [CLI node](../modules/cli-node.md), and lightweight [browser node](../modules/browser-node.md). The authenticated WebSocket transport is one implementation behind the generic Node provider boundary; it is not the definition of every Node.

## Pairing and authentication

1. A new client connects to `/node_ws` in pairing mode and sends `pair_request` with its supported core Node-protocol range.
2. The master creates a pending record; an operator lists and approves/rejects it.
3. The approved client claims `nodeId` plus plaintext `authToken` once and stores it locally.
4. The master persists only the token hash.
5. The client reconnects in authenticated mode and sends `node_register` with the same core protocol range, tool definitions, and optional versioned service capabilities.
6. The master negotiates the newest intersecting core protocol generation before registering the live connection in `nodesManager`. A missing range is legacy generation 1.
7. A compatible Node becomes ready. An authenticated incompatible Node stays connected in an `upgrade-required` quarantine for heartbeat and diagnostics, but advertises no executable tools/services and cannot be selected or dispatched.

## Model-tool flow

1. Main's generic Node registry resolves the exact selected Node to the authenticated remote provider after current-node permission evaluation.
2. Master dispatch sends `tool_call` with call/session IDs.
3. CLI node resolves shared `nodeTools` and optionally asks its TUI interceptor.
4. Browser Node resolves its advertised `browser_*` handlers and applies extension tab/window/site sharing.
5. `tool_call_response` or `tool_call_error` resolves the master request. Current nodes write canonical structured image fields. The master applies the isolated old-node result reader described in [D-node-thread-tool-result-compatibility](#d-node-thread-tool-result-compatibility) only at this remote response ingress.

The browser extension and a machine's managed headless browser expose the same `browser_*` contract, so a Node is selected by where the browser runs; see [Browser Node](../modules/browser-node.md#d-browser-node-shared-contract) and the [managed browser host](../units/browser-host.md).

## File transfer and backend services

- CLI Nodes advertise `features.fileStream:1`. For files of at least 64 KiB, Main sends a WebSocket control request and the Node initiates one authenticated HTTP PUT or GET on `/node/transfer/{transferId}`. Smaller files use the existing JSON/base64 exchange; older Nodes keep that exchange for all sizes. The endpoint binds the single-use ID to the authenticated Node and direction. Streams enforce exact lengths and a 60-second no-progress deadline; writes use same-directory temporary publication and a SHA-256 receipt. A lost or invalid post-publication receipt has an uncertain destination outcome. Browser Node does not implement file transfer.
- Main waits 30 seconds for a data request and flushes GET response headers as soon as it claims the request. CLI clients wait 30 seconds for GET headers or for the PUT response after the body, and use a 60-second no-progress deadline while uploading or receiving data; these are not total transfer deadlines. HTTP status errors name the transfer endpoint and status. Deployment proxies must route `/node/transfer/` to Main and allow large, unbuffered, long-running requests. The route is designed for HTTP/1.1 clients and proxy upstreams; HTTP/2 upstreams retain Kestrel's server-wide minimum response rate.
- Nodes may advertise fixed versioned backend services separately from model tools.
- Code filesystem/Git use correlated `node_service_request` responses.
- Optional remote PTY lifecycle uses requests; latency-sensitive input/resize/helper acknowledgements use `node_service_command`; output/exit/helper-open use `node_service_event`.
- Backend service calls do not pass through model-tool approval and reject absent/old capability versions instead of falling back to master paths.
- Terminal `code` helper uses node-local capability IPC and existing authenticated transports; it receives no master/browser credential and targets one explicit Code-capable terminal attachment.

## Session events

CLI node's local loopback trigger and other authenticated node senders use `session_event`. Master permits delivery only when the target session currently selects that node. The authenticated connection's node ID, not a payload claim, is the authorization input.

Remote background exec completion is a narrower protocol exception, not a generic session-event grant. Before dispatch, Master reserves the generated exec ID across the source canonical Session and its bounded aliases, then signs a capability scoped to the authenticated node, original source ID, and exec. A Main-side reservation collision allocates another ID before either Node can start a process. Only after the CLI node's exec crosses the timeout boundary does it send the optional structured `remote_exec_background` notice before the ordinary tool response; Master verifies the authenticated socket/capability and transitions that exact reservation to active rather than creating liveness from an unsolicited notice. Foreground success and definite pre-start rejection release the reservation; ambiguous transport outcomes retain it without claiming completion. The CLI node persists the exec/capability, submits one deterministic completion event through correlated request/ACK transport, and retains an unexpired entry for retry until Master durably accepts it. The shared manager instead drops a background tracking record strictly after 24 hours without inspecting process state or sending a completion event. Main applies the same TTL to transient remote reservations/claims from activation when available, otherwise reservation, so Node-side expiry does not leave wait liveness accepted indefinitely. Durable completion admission clears unexpired reservation or active state. Disconnect does not clear unexpired active/outcome-unknown state or imply completion. Local Session rename keeps the original capability ID while current canonical/alias ownership remains valid for waits; deletion clears all matching transient state. The registry is not persisted or reconstructed after Main restart. Master derives authorization from the signed start-time grant rather than mutable `currentNode`. The deterministic mailbox identity suppresses an exact retry while its row remains retained; the exact Session owner separately bounds its authoritative receipt field to the newest 32 accepted IDs.

## Heartbeat

- Master and CLI node both send WebSocket protocol ping frames every 30 seconds and require liveness within 10 seconds.
- Browser WebSocket automatically answers master's protocol ping.
- The browser extension also sends JSON `ping` every 25 seconds; current C# Main replies with JSON `pong`. Persisted disabled intent prevents reconnect alarms from overriding user Stop.

## Approved-node administration

- Remove deletes the approved hash, invalidates an unclaimed handoff, and closes the online runtime.
- Move preserves approved metadata/hash under a new ID and closes the old runtime. The client must update/restart or re-pair because no protocol rewrites local credentials.

## Tool-result compatibility

- Current CLI and browser-extension screenshot writers emit `inlineData` with `mimeType`; they never write text markers or source-specific base64 fields.
- `dotnet/Foxwarm/Nodes/RemoteNodeResult.cs` is the one read-old boundary for remote node results. It recognizes prior `{image, encoding, format}`, `{screenshot, mimeType}`, `__IMAGE__`, and `__SCREENSHOT__` wire shapes and converts them to the current structured form before generic tool-result processing.
- The generic image pipeline does not recognize those old node shapes. Identical text from master tools or MCP remains ordinary tool output.
- The compatibility file, its test, and its single `NodesManager.handleToolResponse` call form one deletable unit. They can be removed together after supported nodes and extensions have all upgraded to structured writers.

## Bootstrap and setup

The master serves current launch scripts, compose, PowerShell, a minimal dynamic source archive and a credential-free Browser extension ZIP from published runtime assets. Browser onboarding obtains private pairing details through a separate authenticated API and uses deployment-relative download links. The `skills/node-setup/SKILL.md` source skill is the single operator-facing pairing/bootstrap workflow. Agent-isolated worker creation begins only after an approved node is online.

## Units


- [CLI node client](../units/cli-node-client.md)
- [CLI node proxy](../units/cli-node-master-proxy.md)
- [CLI node TUI](../units/cli-node-tui.md)
- [browser node extension](../units/browser-node-extension.md)
- [shared node tools](../units/shared-node-tools.md)
- [shared Node protocol](../units/shared-node-protocol.md)

## Design decisions

### D-node-thread-unified-edit

[2026-10-31] Current CLI Nodes advertise `features.unifiedEdit:true` without changing the core protocol range. Current Main projects advertised edit capabilities to the [unified model surface](../units/shared-node-tools.md#d-unified-edit), omitting the standalone patch tool. Current Nodes retain the legacy `apply_patch({input})` wire handler/advertisement so older supported Main can still send patches.

At the authenticated resident boundary, `features.unifiedEdit:true` enables native unified forms. The .NET Node additionally advertises `features.editSpan:true` for `oldTextEnd`. Without unified edit, Main maps a single replacement to legacy `edit` and an `apply_patch` field to the legacy patch wire call. Session-owned batches and `replaceAll:true` on pre-unified Nodes, and any edit containing a span on Nodes lacking either feature (including TypeScript CLI), use Main's authorized complete-source read, including the Node's read approval. Main validates all original-content ranges and sends one edit whose `oldText` is the complete original and `newText` is the final result. For spans it publishes the computed line report only after success. Complete programmatic content is preferred; older/bounded replies require the existing correlated byte transfer only after the approved read. Only pre-unified JavaScript replacements need dollar escaping; unified peers already use literal replacement. Matching or read failure prevents the edit; the complete captured original must match exactly once. A concurrent prefix/suffix that leaves that match intact is preserved by legacy substring replacement; this is not compare-and-swap. An effect is never retried after ambiguous transport failure, and no backend write bypass or multi-file transaction is introduced.

External MCP callers can use spans only with both features. Pre-unified external peers retain single replacement (including explicit `replaceAll:false`) and patch translation. All forms that would require a compatibility read reject before dispatch with an upgrade-needed error. The compatibility adapter does not grant external whole-source, Session-transfer or Code-service authority.

### D-node-thread-shell-http

An exec-only Shell Node is an authenticated remote Node behind the same provider/selection boundary. It uses the existing pre-created per-node credential and a genuine HTTP long-poll transport, without client JSON parsing, WebSocket emulation, filesystem services, or external-owner capabilities. The current C# Main supports the existing POSIX sh/curl client and an explicit Windows PowerShell 5.1 dialect, independent of Main's host OS. Main keeps the original dispatch Session, generated exec ID, and signed completion grant; the client reports only that task's result. Foreground timeout transitions to the same background command and its completion uses the existing durable Session-event admission/ACK boundary. No network failure requeues an already delivered command.

The client drains output while retaining only fixed 4 KiB head/tail samples and total bytes; it does not save full logs. Its startup directory supplies default/relative cwd without creating Agent directories. HTTP runtime state, task contexts and bounded receipts are process-local, so restart/loss of context means an unknown outcome rather than crash continuation. Completion expiry does not kill a command or remove an active collector. Exact current implementation and validation boundaries are owned by [External Shell HTTP](../units/external-shell-http.md).

Official clients recover temporary poll failures, the 90-second polling expiry and Main restart using a read-only registration HEAD followed by a conditional POST. The existing publication/revocation gate checks the current live Shell or WebSocket identity. A proposed connection can acknowledge its own lost successful response without replacing its queue, or replace its exact observed predecessor; automatic recovery cannot displace a conflicting live successor. When no live transport remains after expiry or Main restart, a still-authorized client may recover, with admission order selecting the current connection. A client that observes replacement stops until explicitly started again. Recoverable unavailability, a still-pending poll and replacement have separate marked HTTP reasons. Invalid/revoked credentials and user stop remain terminal; temporary registration failures wait two seconds between attempts. Existing POST/poll/report clients retain their wire contract; current clients fall back to legacy one-shot registration when the server lacks the HEAD handshake. Report workers retain their delivered task's original connection rather than adopting new polling state.

### D-node-thread-onboarding-options

[2026-09-28; updated 2026-10-26] Node onboarding supports both the existing shared-pairing-token request/approve/claim lifecycle and authorized `/node token <node-id>` pre-creation. Direct creation immediately persists a per-node token hash and returns plaintext once to that command caller; it does not create a pending pairing or reuse the shared token. Both paths authenticate through the same per-node Node identity and register before capabilities are available. The pending request's full ID, not an unrelated six-digit display code, is the approval reference. Old pending registry records are readable while new writes drop the old code without losing unclaimed approved credentials. No core protocol generation change is required; existing registered Node credentials remain valid.

The optional top-level `url` supplies public bootstrap instruction/download examples, including an optional deployment path, but never changes the listen address, internal API origin, or the file-mode downloaded script's request-derived default host. Hosted templates prefer the configured tenant URL and path prefix, otherwise the reachable request origin (see [bootstrap address ownership](../units/external-nodes.md#bootstrap-address-ownership)). A path-prefixed example passes explicit `--host`/`-HostUrl` so the Node preserves that route. The exact startup, credential-file, and client-display behavior is indexed in the registry, bootstrap, and CLI Node units.

The independent Nodes Workbench page shows Node metadata without Session lists, filters, usage or inspectors. New nodes opens friendly setup methods and pending approvals through authenticated Main APIs. [2026-12-03] Methods are grouped by platform (Windows, macOS, Linux, Android, Browser), each an ordered method list whose first entry is the recommended default; the device's platform is preselected per opening and not stored, and a platform switch is only a method switch. A planned Windows/macOS desktop app is a new first entry under those platforms. Mapping and UI: [WebUI Node onboarding](../units/webui-node-onboarding.md). Commands inline complete addresses, prioritizing configured `url`, using a replaceable example host for CLI help or the browser deployment address as a GUI suggestion; a user override wins. Pending summaries exclude approved offline handoffs and expose no credentials. Approval is explicit and stale/repeated approval cannot mint a second identity.

Linux CLI (including systemd), macOS CLI (including background start), interactive CLI, Docker (including manual Compose), and Windows default to pairing approval and can switch to a pre-created token. Linux and Windows Shell use direct authentication only. Generated POSIX Shell bootstrap streams into `sh -s --`; Windows Shell and CLI invoke downloaded script content through a ScriptBlock with separately bound parameters. CLI program/state directories remain persistent. Browser uses the existing request/approve pairing flow, with a credential-free unpacked extension download, directly visible authenticated address/token details, concise browser-specific installation steps and explicit sharing. Creation is always an explicit action; method/mode changes and command updates never create or rotate an identity. One modal-owned created identity can supply every method's supported direct-auth input. Its bound name/address remain separate from editable pairing drafts, while directory changes regenerate commands with the same credential.

Browser setup credentials are modal-owned, not persisted or placed in ordinary summaries, URLs or logs; closing aborts requests and discards modal state, but does not revoke an already accepted creation. No recovery or automatic creation retry is introduced. No new pairing identity, claim protocol or token platform is introduced. Implementation: [WebUI Node onboarding](../units/webui-node-onboarding.md) and [authenticated onboarding routes](../units/webui-node-onboarding.md).

### D-node-thread-call-cancellation

A Node may advertise optional `capabilities.features.toolCallCancellation: true` for ordinary non-exec calls. C# Main sends correlated `tool_call_cancel {callId}` when that dispatched call's Session cancellation or deadline ends its wait. Only that authenticated connection receives the cancel; unsupported clients retain unknown-outcome behavior. Browser Node aborts the exact call's pending Ask/queued work and discards canceled results; the C# CLI Node forwards the cancel to its managed browser host. Already accepted page effects cannot be undone and are not retried.

[2026-11-18] Current .NET CLI Nodes on native platforms advertise `features.execControl` and answer correlated `exec_control_request` (stop) for a background Session exec with `exec_control_response`; Main sends it only to such Nodes, waits at most 15 seconds and never resends. Contract: [exec control](../units/remote-exec.md#exec-control).

This capability does not change persistent exec. Its separately negotiated `execWaitCancellation` still ends foreground waiting through the existing background-registration handshake while retaining exec reply correlation and process lifetime. No Browser-specific Core routing is introduced.

### D-node-thread-tool-service-split

Model tools are agent-callable and may pass client approval. Backend services are fixed capability-versioned protocols for trusted master features.

Generic Node/provider ownership is canonical in [D-dispatch-generic-node-providers](./tool-dispatch-node-execution.md#d-dispatch-generic-node-providers).

### D-node-thread-authenticated-identity

Master authorization binds to the authenticated WebSocket node identity. Node IDs in event/tool payloads are data, not authority.

### D-node-thread-core-protocol-compatibility

**Independent external-protocol constraint.** Existing authenticated Node clients consume this boundary; the [generic Provider design](./tool-dispatch-node-execution.md#d-dispatch-generic-node-providers) must compose with it rather than silently changing resident-client semantics. Version negotiation and adapters are implementation choices only where a real supported peer requires them.

[2026-09-19] Current Master and CLI Node offer core range 1-3; current peers negotiate 3 and authenticated older peers retain their exact v1/v2 internal Session paths. Authentication alone is not compatibility: malformed or disjoint offers remain connected but quarantine executable capabilities until upgraded. A negotiated-v3 authenticated TypeScript or .NET CLI additionally advertises `externalToolOwner:1` only when it can execute without a Session-only interceptor. Main rejects absent capability, older negotiated v1/v2, unavailable/unadvertised tools and mixed or malformed Session/external owners before effect. The disjoint `{kind:'external',externalId,contextId}` request has no invented Agent, Session or filesystem sandbox. The authenticated remote wire supports first-party CLI read/write/edit/apply_patch/exec and Node default cwd, but not browser tabs or master/executable-provider external effects.

External command ownership uses a separate signed capability binding authenticated Node ID, actual external identity, live context UUID and exec ID. Main reserves before dispatch, retains at most 20 bounded records per context, and accepts background/final receipts only from that authenticated Node with the matching signature. The 20-record bound is retention, not a lifetime execution quota: reserving another command evicts the oldest completed record, while 20 unresolved records reject another dispatch before effect. An evicted ID is unavailable for query; context release still notifies Nodes used by earlier evicted commands. Query rechecks the original concrete `node:.../exec` rule and scoped ID; disconnecting one HTTP POST or selecting another Node does not kill an already-started process or grant its output to a different context. Node-reported final cwd updates the selected context only if its selection generation has not changed. DELETE, idle expiry and shutdown synchronously fence the context before releasing its result authority; authorization and provider-resolution awaits recheck that fence, and the authenticated Node transport checks it immediately before its WebSocket send, so neither a late reservation nor an unsent effect can escape disposal. A command already sent is not killed; best-effort Node cleanup removes local artifacts only after confirmed process exit and retains artifacts whose tracking expires without confirmed exit. Main restart does not restore result authority; unsupported providers and unknown outcomes never fall back to master or retry effects. This is process-local ownership, not OS isolation or durable command recovery.

Core protocol compatibility spans request IDs, results, execution IDs, session events and service framing; backend service versions remain subordinate feature metadata.

Generation 1 uses the official pre-generation-2 transport/completion contract. Persistent exec is its only current compatibility bridge: Master first sends the ordinary one-hyphen petname, falls back to a newly allocated `exec_<petname>` only after the exact legacy pre-start validation error `Persistent exec ID is invalid.`, and retries a legacy allocation only after the exact pre-start duplicate message for that attempted ID. Structured collision retry remains the generation-2 contract. Timeouts, transport ambiguity, generic errors, and any response that could follow process start never retry. Each actual exec, capability, ACK, mailbox event, receipt, recovery record, timeout result, and returned ID therefore uses one exact successful identity without an alias.

### D-node-thread-remote-exec-completion

**Derived completion design for the directly selected [process-versus-foreground lifetime](../behaviors/execution-and-waiting.md#exec-waits-for-a-process-it-does-not-lease-its-lifetime).** Authenticated remote identity and owner-bound events make completion usable after a foreground wait ends. A notification or connection loss does not itself prove process termination or authorize replay.

Remote exec completion uses an acknowledged, retryable, start-authorized protocol. The authenticated socket identity and a Master-signed capability bind one node, source session, and exec ID; changing `currentNode` after start does not revoke that completion route. Master acknowledges only after the deterministic external event is durably accepted. The deterministic external event ID is the mailbox intent identity, so an exact retained mailbox row suppresses its retry before or after application. The exact Session owner also retains the newest 32 accepted IDs, guaranteeing suppression after mailbox cleanup while an ID remains in that authoritative field. Eviction from Session receipts does not promise that an older retry will be re-admitted because its exact mailbox row may still exist. Generic node-originated session events retain the ordinary current-node ownership rule.

[2026-09-02] Main reserves each remote exec identity before dispatch across the source canonical Session and bounded aliases. The signed capability binds authenticated node, original Session ID, and exact exec; the record separately retains Main-derived Agent ownership. The official Node's post-timeout notice may only transition that exact reservation to active, so cross-Node generator collisions cannot start duplicate IDs and a late registration after completion cannot recreate state. Foreground success from a Node advertising structured background registration, synchronous send failure, and definite pre-start rejection release reserved state; disconnect/timeout ambiguity retains outcome-unknown state; durable completion clears any state only after admission. A current Main conservatively retains an old Node's structurally ambiguous successful exec response until completion, deletion, or Main restart, preventing identity reuse during rolling upgrade without parsing model-visible text. Local rename rebinds Agent ownership while validation includes the current canonical ID and aliases, and Session deletion clears matching reservations/claims. Local and Worker wait validation consult only active records after exact-owner local active-exec and queued-completion checks. This adds optional capability/fields/messages that old peers ignore, so the bounded core range remains 1-2.

[2026-09-06] Background exec tracking has a strict 24-hour TTL without a new protocol message. The Node removes any `notifyOnCompletion` registry record whose age from `startedAt` is greater than 24 hours before status/liveness inspection, does not kill the process, and can no longer emit its completion event. Main opportunistically prunes transient remote exec state on existing reserve/activate/validate/clear access paths using `activatedAt` when present and otherwise `reservedAt`, with the same strict boundary. There is no timer, persistence, or core protocol generation change. During rolling upgrade, a newer Node may drop its record while an older Main can retain its process-local claim until completion, deletion, or Main restart; a newer Main bounds claims from older Nodes even if they continue tracking longer.

### D-node-thread-rename

Approved-node rename is registry move plus disconnect, not live protocol migration; local client credentials remain an operator concern.

### D-node-thread-helper-ipc

The terminal helper has only local capability IPC. Path resolution and remote routing stay inside trusted node/master processes and one Code control owner.

### D-node-thread-tool-result-compatibility

Official node and browser-extension tool writers use the current structured `inlineData` / `inlineDataItems` result fields with camel-case `mimeType`. Old source-specific image payloads are read only by one pure compatibility adapter at the master remote-node response ingress. Generic tool processing accepts only the current structured fields. Keep the adapter isolated so deleting its file, tests, and one ingress call is the complete migration from read-old/write-new compatibility to a strict current-node requirement.
