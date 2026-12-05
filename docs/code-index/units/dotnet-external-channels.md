# Unit: Shared external channels and managed adapters

Files: `dotnet/Foxwarm/Channels/ChannelRegistry.cs`, `dotnet/Foxwarm/Channels/ExternalChannelContext.cs`, `dotnet/Foxwarm/Channels/ChannelAuthorization.cs`, `dotnet/Foxwarm/Channels/ChannelFileNames.cs`, `dotnet/Foxwarm/Channels/ChannelProgress.cs`, `dotnet/Foxwarm/Channels/ManagedChannels.cs`, `dotnet/Foxwarm/Channels/ChannelFailure.cs`, `dotnet/Foxwarm/Channels/ChannelHealth.cs`, `dotnet/Foxwarm/Channels/ManagedChannel.cs`, `dotnet/Foxwarm/Channels/TelegramChannel.cs`, `dotnet/Foxwarm/MessageRouter.External.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Channels.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ChannelDelivery.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ChannelFiles.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ChannelFilePaths.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ChannelTurns.cs`

Secondary files: `dotnet/Foxwarm/MainHost.cs`, `dotnet/Foxwarm.Tests/Channels/InitialChannelStartupTests.cs`, `dotnet/Foxwarm/Sessions/SessionBoundary.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionDeletionChannels.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Presentation.cs`, `dotnet/Foxwarm/Sessions/Turns/LocalSessionTurnHost.cs`, `dotnet/Foxwarm/Sessions/Turns/LocalSessionTurnHost.Tools.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionEntry.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionRegistry.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionTurnRunner.cs`, `dotnet/Foxwarm/Sessions/ModelRetryNotice.cs`, `dotnet/Foxwarm/Models/ModelConfiguration.Install.cs`

## Purpose and current boundary

Provides the shared external-channel authorization, routing, persisted attachment, delivery, transient progress and managed-lifecycle path, with Telegram Bot API polling, the [Matrix/Weixin transports](./dotnet-matrix-weixin.md) and [WeWork callback/WebSocket/stream/media transport](./dotnet-wework.md). The [official QQ Bot gateway and media adapter](./dotnet-qqbot.md) shares these owners. Main TUI and the final entry/service cutover are separate work. Public administration is mapped in [command administration](./dotnet-command-administration.md). The TypeScript [channel module](./dotnet-external-channels.md) remains a compatibility/reference map, not a claim that those adapters run in .NET.

## Stable symbols and callers

- `ExternalChannelContext` keeps channel type, configured instance, conversation, sender and reply closure separate. A target splits at its first colon; the conversation remainder is not split again.
- `ChannelRegistry.Register`/`Get`/`SendAsync` own the single transport registry shared by WebUI, managed adapters and temporary MCP reply contexts. Registration does not create a persisted attachment. Text-only registrations adapt to the richer text/file/typing/lifecycle contract. Native progress and lifecycle-active hooks are optional parts of that same registration, not another transport registry.
- `ChannelAuthorizationOwner.Inspect` combines the captured startup allowlist with the current configured allowlist, type/instance wildcard rules and the persisted per-conversation override. Telegram uses the actual sender ID before conversation fallback.
- `MessageRouter.HandleExternalMessageAsync` performs discovery, authorization/guest provisioning, shared command detection, exact binding resolution, optional authorization-gated current-message materialization and ordinary User queue admission. Original ingress authorization is captured before guest creation; first guests do not gain media-fetch permission from the resulting attachment override. Slash detection uses original text before ingress metadata is placed inside the direct-channel User wrapper. Callbacks and turn-presentation IDs are transient, not Session/tool/history fields. `HandleExternalCommandAsync` is also Telegram's direct pre-Router command hook. The completed shared command set is available through the actual selected-Session Main-local WebUI entry; see [command administration](./dotnet-command-administration.md).
- `SessionManager.ResolveChannelAsync` serializes creation for an unbound conversation, durably binds the new owner and compensates a failed creation/bind through `RollbackChannelCreationAsync`. An existing binding to a missing owner is an error, not permission to allocate a replacement. `AttachChannel`, `SetChannelBinding` and `DetachChannel` reuse the existing attachment store and identity admission.
- `RecordLastChannel` writes catalog metadata, not Session JSON authority. `BestChannel` retains narrow current-wrapper and legacy `FROM:`/backtick source readers before the attachment-order fallback.
- `SaveInboundChannelFileAsync` uses the existing Agent/Node file and image owners. `SaveInboundChannelFileFromPathAsync` saves a bounded spool to the already resolved Session through the shared atomic path copier on Main, or the existing whole-buffer Node path under its fixed 10 MiB QQ cap. Raster bytes cross the canonical image-blob owner before queue persistence. `ChannelFileNames` shares the naming/XML descriptor grammar with WebUI ingress without merging external media admission with WebUI upload staging.
- `ChannelAssistantCommittedAsync` presents committed intermediate/final model text and generated image refs. All ordinary automatic text and terminal lifecycle sends are fire-and-forget; they do not hold processor ownership, busy release, next input, Stop or owner drain on platform acknowledgement. Generated image delivery retains its separate awaited contract. Explicit tools continue to await actual transport success or failure.
- `ChannelProgress.Report`/`Decorate`/`Finish`/`Reset` provide bounded target-local ordinary fallback presentation with injectable time for tests. Top-level provider tool calls feed neutral names/counts; exact `wait` is silent in ordinary fallback. Provider-neutral `ChannelTurnProgress` carries top-level LLM/batch-tool facts with stable IDs, original names, statuses and optional model text to native channel hooks; active native targets bypass fallback decoration and sends. Progress never becomes canonical text, another model input or a delivery ledger.
- `ManagedChannels.ReloadAsync`/`ChangeAsync`/`Statuses` start, stop, restart and describe managed Telegram, Matrix, Weixin, WeWork and QQ Bot instances through the small `IManagedChannel` contract. There is no universal async lifecycle lock across joined adapter handlers; the Source-aligned ordering and retained Weixin self-join limitation are documented in [Matrix/Weixin](./dotnet-matrix-weixin.md). Normal Main startup launches eligible instances independently without waiting for all adapters before returning to the remaining Main lifecycle. `StartInitialAsync` retains the aggregate startup task and applies the Source initial policy: four Telegram attempts with five-second delays, and two attempts with three-second delays for the other supported adapters. This bounded initial policy is separate from each adapter's polling/reconnect policy. Dynamic reload remains sequential and does not use initial-start retries. Reload takes over pending initial-start intent for all managed instances; a successful explicit stop/restart supersedes that instance's pending intent. Each automatic attempt also checks current eligibility. This prevents a later backoff retry from undoing disable/save or stop, without cancelling or serializing already-admitted initialization against ordinary reload/stop. The managed owner retains initializing adapters as well as running transports: ingress stop closes admission under the same gate as transport registration, stops both sets and joins original initializers through their cleanup. ApplicationStopping closes publication and cancels pending initial retry delays; stop/drain joins retained startup and cleanup. A stopped initializer cannot register or create its configured attachment later. This is not a universal async lifecycle lock or a change to adapter network timeouts. Configuration/Setup/`set_config` share the existing installation lane and reload all managed instances, including unchanged entries. Reload does not unregister WebUI or temporary MCP transports.

Named startup attempts, skipped reasons, registration, exhaustion and aggregate outcomes are diagnostic-only. `ChannelFailure` retains fixed operation stages and typed numeric HTTP/API/gateway codes without raw vendor bodies, credential-bearing URLs, configured user lists or invalid configuration values. Errors arriving during adapter open are not erased by later transport publication. Registry-based `running` means transport ownership, not vendor authentication or end-to-end account health.

### Channel status errors

**User decision (2026-11-10): the Setup channel error (`lastError`) shows only while a channel is actually failing and clears when it recovers.** This is the contract of the status projection; the WebUI attention marker reads that same field and has no separate state. `ManagedChannels` keeps two kinds of status error:

- **Lifecycle failures** (start, stop, reload, including exhausted initial attempts) are kept until that channel next starts successfully. They win over a runtime error in the projection.
- **Runtime failures** of a running channel are a small set of currently failing paths per channel, not a history. Each adapter receives a `ChannelHealth` handle and reports through it: `Fail(path, error)` records or replaces the entry for a named path ("Telegram polling", "QQ Bot gateway"), `Recover(path)` removes it once that same path succeeds again, and `Log(error)` writes only to the Main server log. `TrackAsync` wraps a send so a delivered message recovers the sending path and a channel-level failure records it. The projection shows the most recently failed path. A stopped, restarted or failed-to-start instance is detached from reporting, so late callbacks from a retired adapter cannot change its successor's status; stopping also clears the runtime errors.
- **What counts as a failure.** Expected self-healing events are log-only: a long poll that ends normally, a protocol-requested reconnect, an invalid-session or missed-heartbeat reconnect, resumable gateway closes, a server close of an established WeWork socket, a request one inbound message could not handle, and a send rejected for one message or conversation (`ChannelFailure.ChannelLevel` limits send failures to network errors, 5xx, rate limits and rejected credentials). A dead polling or gateway loop, a reconnect that cannot be made, a gateway close that rejects the bot, a rejected subscription and a send that fails after the adapter's own retries are failures. Where each path recovers is in the adapter units.
- **Text.** `ChannelFailure.Describe`/`Sentence` produce one short sentence, "<what failed> failed: <cause>.", from the stage or path and the most useful typed cause on the exception chain (numeric status or close code, a mapped socket condition, a timeout). Exception type names, vendor messages, URLs, credentials and paths never appear; `ChannelFailure.Diagnostic` and a bracketed detail keep the typed detail in the Main server log.

## Admission, commands and persistence

Unauthorized `/whoami` reports only the current sender/target, without attachment resolution, guest creation or model admission. Ordinary admitted content is `QueueItemType.User` with external `QueueSource`, never inter-Session or task authority. Source-time/hint wrappers preserve body whitespace, structured image parts and escaped attributes; send-only remains inbound-enabled and carries its explicit-reply notice.

Failed channel-candidate compensation keeps ordinary creation publication unchanged. It claims the exact candidate through the existing deletion/mutation admission owners, waits for accepted mutations, revalidates current ownership and ordinary attachment blockers, and checks direct-child membership, queue, active history and foreground state before retirement. A still-unused candidate is retired on its existing save lane; active JSON/frontier, its owned new Archive branch, catalog membership and live ownership are removed without persisting unrelated exec tracking. This restores cleanup under a denied top-level state-directory temporary write when the nested Session directory and existing SQLite owners remain writable. It is not an atomic rollback promise for arbitrary storage failures. Successful cleanup rethrows the original bind error; actual cleanup failure reports both errors and the candidate ID. After retirement starts, failed cleanup retains the existing same-host partial-delete receipt, exact owner and completed cleanup stages. An explicit null-source, nonrecursive `DeleteAsync` can continue that lifetime after storage access is restored. This manual path uses ordinary deletion and retains any remaining Archive; it does not resume creation compensation or automatically repair state after restart.

A candidate may already be visible to another normal ingress before binding. If it has a direct child or accepted queued or consumed/active work, compensation leaves its usable owner and accepted work intact and reports a cleanup conflict alongside the bind failure. Child membership is checked from the existing claimed and revalidated catalog selection after admitted mutations drain. Accepted child relationships are not detached, and the original parent lifetime remains reserved and usable for `<parent>` delivery. Creation rollback does not remove such independently admitted work. Claim release retains ordinary processing admission; it does not retry the failed channel binding. Explicit published-Session deletion still uses its own queue/Stop and retained-Archive policy. Existing detach-then-attach command partial effects are unchanged.

Unknown slash text follows ordinary authorization and configured guest admission on all external channels; [catalog classification](./dotnet-command-administration.md#d-slash-catalog-classification) also gates Telegram's direct hook before command authorization. The generic Router command gate protects override-only conversations from administrative slash commands. Telegram's Source direct command hook is a distinct earlier entry path and is preserved as such; it is not described as a stronger common command middleware. Single/inherited guest allocation uses the existing Agent and Session creation owners, with their Node validation and partial-effect semantics. [2026-11-10] Guests take their policy from `guestAgent.template`: an inherited guest is created by the template (its creator), and a single-mode guest Agent must be the template or created by it and use the configured Node as `defaultNode`. The template must exist and have local rules on its creator chain. Without a template, provisioning refuses unless the configuration sets `isolated: false`.

The existing `channels.json` owner accepts supported legacy string/object bindings, `push-only` and the old group-wide flag. Normal writes use current names. Writes use the shared [durable state-file helper](./dotnet-node-primitives.md#durable-state-files); a failure after its rename still counts as persisted. Ordinary mutations retain live state if persistence fails; a critical bind restores its prior live map and surfaces its error. This is not a transaction across channel, Agent and Session files. Identity rewrite and deletion retain their existing claims and representation-sensitive behavior; see [coordination storage](./session-deletion-storage.md).

The shared [command administration owner](./dotnet-command-administration.md) defines catalog/help/autocomplete, source-facing replies, actual caller distinctions and completed effects. Channel runtime/auth/mode/override and attach commands continue using these same channel owners, including actual `/channel weixin-status|login|wait` through the [configuration/Setup owner](./dotnet-matrix-weixin.md#configuration-setup-and-lifecycle-ordering).

## Delivery and lifecycle

An `ask_user` question is delivered once as ordinary transient text to the Session's attached normal-mode channels, excluding WebUI; closing a question sends nothing. Inbound channel messages are ordinary user input, so a reply answers a question the Session is waiting on ([structured user questions](./session-questions.md)).

Automatic text, generated images, typing and progress use normal persisted attachments and skip send-only targets. Automatic text excludes WebUI, whose committed-event path already presents the message. Temporary MCP reply contexts are unattached and therefore receive no automatic fanout. Empty terminal turns schedule a lifecycle hook without sending empty Telegram text. Successful finish-after-send handoffs remain terminal; explicit waits and handoff waits carry a separate suspended lifecycle, with neither terminal text nor `TurnFinal`. Passive WeWork presentation stays open across that ending. The runner finalization hook closes transient presentation before releasing/retriggering its processor without awaiting automatic text or lifecycle delivery. Escaped failures can produce terminal presentation only before a final has been handled; a later strict idle-release or post-final maintenance failure retains its existing persistence/error/busy rollback behavior without a second external semantic final. Interrupted shutdown does not fabricate a terminal response. Display-only `llm-stop` notices remain canonical history/WebUI records, not additional channel finals. Automatic transport failures remain diagnostic-only, without a replacement model failure or replay.

`send_to_channel` keeps caller authorization and exact-owner admission; a migrated legacy isolated Agent's generated layer denies it. `send_file` keeps existing Node staging/path authorization and receipts while dispatching supported external transports. Session fanout reports successful deliveries, send-only/no-file skips and unavailable/failed destinations; explicit direct failures remain failures. Neither operation creates destination history or queue rows. A successful API response is a transport outcome, not proof that a person received or read it.

Retry presentation sends the initial/final Source channel snippets rather than cumulative stored notice text; a terminal retry attempt suppresses a second generic request-failure response. Generic terminal failures send the existing plain error form, not the stored notice markup.

Progress is disabled without a valid configured interval from 30,000 to 1,800,000 milliseconds. It has fixed cadence, running heartbeats, per-target counters/baselines, bounded retained state and one-hour idle expiry. Normal automatic text consumes its own target's pending counts; direct tools are not decorated. Completion does not wait for an in-flight standalone progress send, and reload resets/fences future progress work.

## Telegram wire contract and deliberate media order

The adapter follows the used Telegraf 4.16.3 path: register commands, resolve bot identity, delete the webhook without dropping pending updates, then poll from offset zero. Batch offsets advance to the last update plus one; polling makes its final offset-sync attempt after abort/handler settlement. Stop aborts polling without joining handlers or final offset sync, including installer reload and Main shutdown. Main retains ownership of adapter startup, ingress abort and dependency teardown, while accepted Session owners retain their own drain boundary. HTTP status 500 and above is classified as a server error before parsing the body, including non-JSON gateway bodies. Network/429/server polling failures retry with the existing Source delay rules; 401/409 terminate polling without offset sync.

Text and photos ignore bot senders; the document path intentionally retains Source's missing bot guard. Recognized commands accept an own-bot suffix and preserve multiline raw arguments. Unknown slash text keeps its suffix and whitespace for ordinary ingress. Photos choose the final supplied size; documents retain caption/name/MIME. Both download through `getFile` and the file endpoint, store escaped descriptors and canonical image refs, then schedule Router ingress.

**Telegram media storage remains eager and precedes Router authorization.** The adapter also intentionally passes its type (`telegram`), rather than a named instance ID, to the retained storage helper. Thus unauthorized media can leave stored bytes, and a named instance does not gain attachment-aware placement from a different instance binding. This is the preserved contract, not authorization-first deferred media admission. Storage is always on master under the Agent directory; a remote execution Node does not redirect it. Image blobs remain Main-owned.

Current Bot API requests use the pinned Telegraf/node-fetch implementation policy: a 500-second request-through-headers budget, then a fresh 500-second body-consumption budget. Deadline expiry is a retryable transport error; caller or polling/shutdown cancellation is not converted into a network retry. The HTTP client has no additional whole-request deadline. File-endpoint downloads retain the separate Axios path's lack of an application deadline and remain cancellable by adapter stop. Polling's 50-second server wait and final offset-sync's five-second cancellation budget remain independent.

Outbound text/photo/document sends use Markdown with one plain fallback for the Source payload/parse error condition. Other sends retain at most four attempts with 5/10/10-second delays. Upload streams reopen for each actual attempt. Request-context replies schedule observed sends; explicit tools await the transport. No new chunking, outbox, ack ledger or vendor delivery guarantee is introduced.

## Policy decisions

### Telegram timeout policy

**Selected implementation policy.** [2026-10-29] Keep the current separate 500-second API header/body budgets and stop-cancellable downloads without a fixed application deadline. A 100-second managed timeout for both API calls and downloads had previously been accepted; the later Source-parity correction changed that implementation. The current decision retains the resulting behavior after reviewing this history. Exact timeout values remain implementation defaults. Cancellation, polling server wait and final offset-sync budgets are independent contracts.

## Design decisions

### D-channel-identity-vocabulary

Keep adapter type, configured instance, conversation target, and actual sender as separate concepts. Direct delivery accepts one `channelTargetId` rather than ambiguous legacy argument names.

### D-channel-multiple-instances

**Selected configuration design for independently addressable channel connections.** It serves [channel/instance/binding identity](../behaviors/channels-and-replies.md#which-identity-or-binding-should-i-change). Instance IDs and adapter factories implement that distinction; type names alone do not identify a connection or conversation.

One adapter type may have multiple configured instances. Runtime constructs each from the canonical config object plus instance ID.

### D-channel-managed-reload

Configuration reload restarts the complete managed channel set; it is not a field-level unchanged-instance diff.

### D-channel-fire-and-forget-broadcast

Session broadcast has no aggregate failure promise. It dispatches to eligible channels, logs asynchronous errors, and carries generic turn metadata.

### D-channel-ordinary-text-progress

**Directly selected delivery behavior.** Ordinary intermediate text should reach attached conversations as progress while [canonical input and presentation remain distinct](../behaviors/channels-and-replies.md#is-progress-another-reply-or-another-model-input). Adapter throttling/editing is a derived mechanism, not a new model input or evidence of final completion.

[2026-09-01, updated 2026-09-06] The observable enablement, cadence, target exclusions, silent wait and delivery consequences are owned by [Channel progress](../behaviors/channels-and-replies.md#is-progress-another-reply-or-another-model-input).

Main's transient coordinator is keyed by turn, configured instance and conversation. It consumes only provider-neutral top-level tool start/finish facts, storing bounded sanitized names/counts/running IDs. Sanitization preserves underscores while removing controls/Channel markup. Fixed non-sliding timers and independent target baselines determine standalone summaries versus prepends; terminal cleanup flushes only pending unreported activity and reload/TTL fences remove stale timers. It writes no Session history, Archive, catalog or recovery state. Delivery failure does not poison the semantic turn. Explicit tool-owned sends/files/typing bypass decoration; QQ/WeWork resolve passive context inside the adapter. The silent-tool matcher is the exact builtin `wait`, not an alias or suffix match. Detailed scheduled/in-flight cleanup races remain in [Channel core](./dotnet-external-channels.md).

### D-channel-conversation-latest-passive-context

**Directly selected ownership boundary for passive replies.** Each adapter resolves its latest eligible conversation context under [ordinary reply routing](../behaviors/channels-and-replies.md#where-should-the-agents-ordinary-reply-go). Historical QueueSource metadata remains evidence about input, not a command to deliver output to an old platform reply target.

[2026-09-21] [Latest passive-context behavior](../behaviors/channels-and-replies.md#why-can-a-newer-inbound-message-change-where-a-passive-reply-appears) is adapter-local per instance/conversation; no Router, queue, Worker RPC or tool-context receipt fields select automatic replies.

QQ keeps a bounded in-memory latest-message map; normal Session/tool producers do not carry or persist QQ message IDs. Explicit request-level replies retain their original inbound ID, generic direct text is proactive unless real call options select passive delivery, and file sends independently prefer adapter-local latest context. WeWork keeps latest-card aggregation or a bounded latest `response_url` map. Superseding a card removes transient status while preserving substantive text; ordinary text uses the latest unfinished card without requiring turn metadata. `turnFinal` controls completion and structured progress controls progress content; card completion/expiry selects the existing proactive route. A terminal non-stream attachment delivery takes and removes its callback before awaiting send, so the older attempt cannot delete a newer inbound callback. Explicit webhook overrides/proactive sends retain their dedicated routes. These mechanisms add no persisted delivery state, ledger, outbox, or strategy registry.

### D-channel-file-descriptor

**Selected cross-channel representation under [separate file-delivery authority](../behaviors/files-images-and-attachments.md#preview-download-and-delivery-have-separate-authority).** Adapter-local descriptors preserve the source needed by the actual transport. Descriptor shape is a shared protocol mechanism; a successful preparation or WebUI reference is not proof that every channel transmitted bytes.

[2026-08-15] Current inbound attachment context uses one self-closing metadata line with ordered, XML-escaped attributes: images write `<foxwarm-image name="..." node="..." path="..." />`; generic files write `<foxwarm-file name="..." node="..." path="..." mime="..." />`. Every attribute uses the shared Foxwarm attribute normalization/escaping boundary, so quotes, ampersands, angle brackets, controls, and newlines cannot alter the tag grammar. A caption/body remains ordinary text before the descriptor with the existing blank-line separation. The descriptor reports node plus path without prescribing a tool or assuming every file is text. WebUI optimistic previews use the same tag formatter but omit node/path until canonical server reconciliation rather than exposing the temporary upload spool. Existing persisted bracket descriptors require no special handling: they remain ordinary message text and are neither parsed nor migrated.

### D-channel-current-group-trigger-metadata

[2026-08-16] A channel adapter may provide an ephemeral structured metadata
part when it has a reliable native signal about the **current** group trigger.
The Router detects slash commands from the original user text first, then
places the metadata part inside the canonical direct-channel
`<foxwarm-message>` wrapper so the tag survives queueing, Worker serialization,
history, provider formatting, and authorization-gated media materialization
without persisting a parallel flag. A command receives neither the metadata as
arguments nor a queued metadata row. Channels without a reliable signal emit
nothing and must not guess `false`.

QQ group ingress uses exactly:

- Mention trigger: `<foxwarm-metadata kind="group-message" mentioned="true" hint="The current group message explicitly mentioned this agent." />`
- Ordinary trigger: `<foxwarm-metadata kind="group-message" mentioned="false" hint="The current group message is ordinary group chat and did not mention this agent." />`

QQ treats the current trigger as mentioned only when the native event is
`GROUP_AT_MESSAGE_CREATE` or a bounded structured `mentions` entry has
`is_you === true`. The latter is authoritative for all-message mode, where QQ
can deliver a real self-mention as `GROUP_MESSAGE_CREATE`. `bot: true` alone,
content `<@...>` tokens, configured app IDs, READY identities, display names,
and learned/persisted IDs are not mention signals. Missing, malformed, or
false `is_you` remains an ordinary QQ group trigger.

The marker describes only the current trigger, never buffered/local/platform
history. It is lightweight direct-user metadata in WebUI, not a heavy system
card.

## Verification

`TelegramChannelTests` exercises a loopback Bot API through real polling, identity/offsets, eager media, commands, upload replay and text/file sends. `ExternalChannelRoutingTests` checks retained attachment readers, `ChannelCreationCompensationTests` checks rollback under actual directory denial and preservation of accepted work, `InitialChannelStartupTests` checks the retained pending initializer through Main shutdown, and `ExternalChannelDeliveryContractTests` exercises automatic delivery without joining socket acknowledgements. Controlled peers qualify host/wire behavior only.

Matrix/Weixin wire, QR/Setup, controlled-peer and original-frontend qualification is recorded in the [transport unit](./dotnet-matrix-weixin.md#verification-and-limits). WeWork callback/crypto, native ACK/card/media and original-frontend evidence is recorded in the [WeWork unit](./dotnet-wework.md#verification-and-limits).
