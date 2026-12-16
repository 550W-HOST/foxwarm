# Unit: WebUI channel registration and shared DTO contract

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Nodes.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Execs.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiContract.cs`

## Purpose

Registers the .NET WebUI route surface and defines shared request/response/event DTOs, route limits, deployment-relative identifiers, and host-to-client compatibility shapes.

## Stable methods and callers

[WebUI Agent exports](./agent-transfer-export.md) register administrator-only jobs and resumable downloads. Setup publishes `capabilities.agentTransfers`; the Agent list owns frozen state.

Session creation accepts the creation-only `runtime` selector. Hot and snapshot Session DTOs share the [external runtime presentation](./session-claude-runtime.md), showing the observed CLI model/source, source-labeled usage estimate and Continue capability rather than a Foxwarm model default.

Administrator `POST /api/sessions/{id}/acp-model` changes one [ACP selection](./session-acp-runtime.md#model-and-usage-controls) (`model` or `thoughtLevel`, value ID or null) on the exact owner and returns `{session}`. History, live and reconnect Session DTOs carry the controls; the scoped WebUI allowlist excludes the route and its Session view omits `externalRuntime`.

`POST /api/sessions/{id}/retry-now` (`{ waitId }`) asks the exact owner to end the named retry backoff ([Retry now](../threads/session-runtime-presentation.md#d-session-retry-now)) and answers `{ retried }`; with Session Stop's route resolution, administrator only.

`WebUIChannel.Execs` serves a Session's [running background commands](./webui-running-commands.md#running-background-commands) (`GET /api/sessions/{id}/execs`, `POST .../execs/{execId}/stop`) with Session Stop's route resolution; they are browser routes for full WebUI access only, and the Session DTO's `runningExecs` count tells the WebUI when to use them.

`WebUIChannel.Register` composes route groups and injects `SessionManager`, `SessionRuntime`, `TaskService`, `ImageBlobStore`, `TerminalRegistry`, `CodeWorkbench`, and realtime publisher dependencies. `WebUiContract` owns parsing/serialization helpers and bounded pagination/operation results consumed by all partial route units and React WebUI units.

## Contract and side effects

`WebUiContract.Models` supplies administrator `GET /api/models` and the Models save receipt. `modelId` remains the configured ID used for selection display. For the [Chat picker](./webui-chat-composer.md#d-composer-model-option-identity), only tenant-owned concrete entries can also carry the built-in endpoint `service` and a differing `upstreamModelId`, as in Setup's effective preview. [Platform entries](./hosted-platform-models.md), aliases and virtual routes omit both fields. The list never includes connection URLs or credentials.

When Agent membership or user input admission encounters a [transfer freeze](./agent-export.md#d-agent-export), the WebUI returns HTTP 409 with `code: "agent_frozen"` and `error`, including for Session creation, child creation, forks, questions and messages. Already saved message attachments remain in `savedFiles`.

Ordinary Session creation and Agent-main creation place the newly committed root first in the sidebar. Session IDs supplied to the HTTP creation route are not trimmed into a different identity; invalid new leaves fail before allocation. Explicit reserved-ID creation reports a conflict rather than creating a replacement lifetime. Agent creation checks an archived main identity before creating its directory, and the WebUI does not offer a non-inheritable Agent as an inheritance source.

The authenticated model-settings HTTP boundary normalizes trimmed model selections and case-insensitive trimmed effort selections before entering the existing strict settings owner. Empty/default/unset effort clears the raw setting; model selections also recognize clear. Child settings accept `childModelDefault`/`model` and `childEffortDefault`/`effort`, with canonical child fields taking precedence even when null. An explicit model takes precedence over `clear=true`. Unknown fields and invalid values retain validation errors; this does not loosen internal settings DTOs or model/runtime effort validation.

`WebUiContract.ToolCalls` projects the exact-owner [per-call activity snapshot](../threads/streaming-pipeline.md#d-streaming-tool-call-activity) for WebSocket and SSE initialization. Live lifecycle updates use the additive `session-event` envelope without republishing message bodies.

Canonical message content is projected through [WebUI message transport](./webui-message-transport.md) before browser delivery, independently of the shared image converter. Internal Session and provider consumers retain full canonical messages.

Routes are registered behind `HttpServer` normal auth. DTO validation precedes manager/runtime calls; this file does not write Session JSON, Archive, or catalog directly. Accepted/committed/partial failures retain explicit status fields for browser state reconciliation.

`WebUIChannel.Register` installs one exception mapping around every endpoint, used instead of per-route handling for failures that are not route-specific: a request aborted by the client ends silently; `WebUiAccessException` is 403 `WEBUI_SESSION_NOT_ALLOWED`; `SessionAuthorityUnavailableException` is 500 `SESSION_STATE_UNAVAILABLE`; `BadHttpRequestException` keeps its 4xx/5xx status; other `IOException`, `InvalidDataException`, `InvalidOperationException` and `NotSupportedException` are a 500 problem. Main keeps serving HTTP until late in shutdown, after Session admission has closed, so any route that reaches admission or another closed-admission check then gets `HostShuttingDownException` (an `InvalidOperationException`). It maps to 503 with `Retry-After: 5` and `{error, code: "MAIN_SERVER_STOPPING", retryable: true}`: the same request succeeds against the restarted Main. Routes that test `Accepting` themselves keep their bare 503. `MainHttpLifecycleTests` covers the mapping for a loaded and an unknown Session's history.

Authenticated `GET /api/sessions/{id}/nodes` reads catalog identity and real Node topology without admitting a Session owner, returning `nodes[{id,label,selectable,reason}]`. Approved offline and incompatible choices retain useful reasons. [2026-11-10] The `lockedReason` for Agent-bound Sessions is retired with legacy isolation. `POST /api/sessions/{id}/node` admits the actual owner and delegates selection with cwd retention, returning `{session}` after durable publication. The original composer permits busy selection; no new busy/Worker restriction is added. Its semantics are governed by [the original composer decision](./webui-chat-composer.md#d-composer-session-node-picker), with explicit .NET tool/command cwd clearing kept separate in [remote compatibility](../threads/remote-node-compatibility.md#net-external-node-integration).

`WebUiContract.Session` and owner `BuildDto` project effective execution placement into history, composer responses and realtime snapshots, so the original picker survives refresh and reconnect. History resolves the Node from its captured authority snapshot through the owner's Agent binding. Both use the same resolver as `SessionManager.ExecutionPlacement`: trimmed stored selection, otherwise `master`. Retained authority with absent or null `currentNode` therefore presents its actual execution Node without writing a selection or changing cwd, history, settings or usage. Main catalog listings remain bounded projections; rendering does not admit other catalog members or change identity/alias ownership.

For administrators, `WebUiContract.History` returns `persistentMemorySnapshot` verbatim from the same captured `SessionSnapshot.AuthorityEnvelope` used for messages and history boundaries, with an empty string for absent/null values. Full, tail, prefix and after-sequence responses share this projection; reads do not rebuild memory or consult a later owner snapshot. Session state and catalog/list projections remain prompt-free. The original Chat synchronization owner consumes this history metadata; active-history Detailed/Grouped views show its synthetic top snapshot, while continuous history retains its existing suppression. Memory-only refresh does not alter history version/count, so an unchanged reconnect may skip history I/O; a normal history reread or App reload observes the newly persisted prompt.

History projects supported queued user, intersession, background, trigger and onboot inputs separately from committed rows. Compact wakes and unsupported control kinds are excluded. Existing system wrappers remain intact; unwrapped non-user text/thinking becomes a queued-event system wrapper with its source Session. Prebuilt messages retain their role and metadata. `SanitizeQueuedPreviewParts` clones parts, bounds only top-level text/system/thinking to 4,000 UTF-16 units plus the truncation marker, and replaces inline attachments with an omission label. Nested application values remain intact. At most 20 preview rows retain their original queue indices and the existing omitted count. Preview construction never rewrites queued input or canonical history. A preview row carries its queue item's `clientMessageId` when present, so the browser can hand a pending send to it by identity ([D-streaming-optimistic-message-identity](../threads/streaming-pipeline.md#d-streaming-optimistic-message-identity)). Canonical queue consumption publishes one `history-append` WebSocket envelope with the exact appended rows, remaining queue preview and captured history boundaries. Session state precedes this batch, following the original producer contract; the unchanged client can move both timeline sides atomically. Legacy per-Session SSE expands the same batch into its existing individual `message` envelopes.

Queued previews carry `__meta.delivery` for no-wake and when-idle items. `POST /api/sessions/{id}/message` accepts an optional `delivery` (`now`, `no-wake`, `when-idle`); a mode with a Session command is 400 and identity tokens get 403. Administrator-only `POST`/`DELETE /api/sessions/{id}/queue/{clientMessageId}` change the delivery of, or remove, a queued user message and return 409 `QUEUED_MESSAGE_GONE` when it was already taken ([send delivery modes](../threads/message-processing-pipeline.md#d-pipeline-send-delivery-modes)).

Optional `controlRequestId` is a nonempty string of at most 128 UTF-16 units, validated separately from composer `clientMessageId` before command dispatch. Correlated controls use the router's existing message route and revisioned Session-event transport; admission is not completion. History uses the exact owner's current runtime projection with the same builder as live/reconnect and list/Architecture overlays, including durable wait details; the history messages/frontier retain their ordinary captured-snapshot semantics.

Scoped responses omit the prompt snapshot and use role-safe Session/list DTOs. The shared live identity, default-administrator routes, text-only ingress and post-await/admission boundaries are canonical in [shared access](./dotnet-access-identities.md).

Administrator `GET /api/sessions/{id}/state` and per-Session SSE use the same owner `BuildDto` and `WebUiContract.Event` projections as WebUI, not the internal diagnostic `State()` shape. SSE registers before sending `connected` and its initial state. Live commits deliver model text, tool results and terminal channel errors in `type: message` envelopes. Diagnostic-only request-progress is not a public event; ordinary model-stream events remain unchanged. Keepalives recheck scoped authority; disconnect, deletion and host stop release the owner subscription. Administrator access remains full, while scoped identities retain the existing per-Session stream allowlist and cannot read the administrator state/debug routes. SSE has no durable replay.

## Conversation request metadata

The original Conversation projection is merged from the retained frontend rather than reimplemented in this host. Normal model commits preserve `llmRequestId` from the actual request journal; live drafts use the same owner request identity, and Responses parts retain recognized explicit phases. Thus the frontend can infer unmarked commentary only from actual tools in the same loaded CTX-local request, without borrowing adjacent-request tools. Explicit phase remains authoritative and tool-free live text stays visible. The frontend contract is owned by [timeline rows](./webui-timeline-rows.md).

## Tests

`npm run test:published` exercises the original App against published Main.

`WebUiStartupTests` covers normal listener startup and management token handling. `WebUiAccessTests` and `mainHostScopedAccess.e2e.mjs` cover administrator and scoped access.
