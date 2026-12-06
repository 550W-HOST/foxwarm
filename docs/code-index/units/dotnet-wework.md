# Unit: WeWork callback, WebSocket, streams and media

Files: `dotnet/Foxwarm/Channels/WeWorkChannel.cs`, `dotnet/Foxwarm/Channels/WeWorkChannel.Callback.cs`, `dotnet/Foxwarm/Channels/WeWorkChannel.WebSocket.cs`, `dotnet/Foxwarm/Channels/WeWorkChannel.InboundMedia.cs`, `dotnet/Foxwarm/Channels/WeWorkChannel.MediaSend.cs`, `dotnet/Foxwarm/Channels/WeWorkCrypto.cs`, `dotnet/Foxwarm/Channels/WeWorkStreamAggregator.cs`

Secondary/integration files: `dotnet/Foxwarm/Channels/ManagedChannels.cs`, `dotnet/Foxwarm/Channels/ChannelRegistry.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ChannelTurns.cs`, `dotnet/Foxwarm/Sessions/Turns/LocalSessionTurnHost.cs`, `dotnet/Foxwarm/Models/ModelConfiguration.cs`

## Purpose and callers

Implements the used legacy group-webhook, intelligent-bot HTTP callback and optional AIBot WebSocket adapter through [shared external channels](./dotnet-external-channels.md). `ManagedChannels` constructs it from the canonical configuration object under one configured instance ID. Ingress uses the existing Router, sender authorization, commands, Session attachments and queue; files and images use the existing Main/isolated Node owners. This adapter adds no Session engine, registry, persisted receipts or replay layer.

Conversation-latest passive context and proactive priorities are governed by [channel decisions](./dotnet-external-channels.md#d-channel-conversation-latest-passive-context) and [WeWork proactive delivery](#d-channel-wework-aibot-proactive-delivery).

## Stable symbols and transport

- `StartAsync` starts the separately configured `listenPort`/`listenPath` Kestrel callback listener and/or the optional WebSocket connection. Readiness accepts a nonempty legacy `webhookUrl`, complete callback listener/token/AES-key configuration, or enabled WebSocket bot ID/secret. Callback operation is independent of administrator HTTP, WebUI, Trigger and administrator-token initialization; it does not add administrator-authenticated routes. The internal transport dependency can restrict synthetic callback fixtures to loopback.
- `VerifyCallback` requires GET timestamp, nonce, echo and matching signature. `HandleCallbackAsync` preserves JSON/XML parsing, casing/wrappers, the 100 KiB JSON/XML body limit, passive response forms and errors. **POST is not universally authenticated:** plain legacy input is accepted, and encrypted signatures are checked only when timestamp, nonce and signature are all present. Query and `x-tif-*` headers retain their actual fallback roles. Encrypted passive replies require timestamp and nonce; otherwise the passive object is plain. Missing crypto for an encrypted POST returns the existing success response without admitting the body.
- `WeWorkCrypto` implements sorted ordinal SHA1 signatures, Base64 AES-256-CBC with key-prefix IV, random 16-byte prefix, big-endian message byte length, trailing receive-ID handling and manual 32-byte padding. Resource decryption takes a per-resource key before the callback-key fallback. It does not replace this protocol with ordinary 16-byte PKCS7 or add receive-ID authentication.
- `ProcessInboundAsync` distinguishes sender, username, conversation/chat type and instance, strips configured self mentions through the existing Router and keeps 15-minute msgid/result deduplication. After asynchronous preparation, the existing adapter gate atomically rechecks the ID, allocates the card/context and caches the initial result; concurrent ordinary text retries admit one captured Router dispatch outside that gate. Media/network preparation stays outside the gate, failures do not cache admission, and requests without an ID remain independent. Eager text/image/file/mixed/voice/quote normalization precedes Router authorization; event input is ignored and other types keep their fixed placeholders. Direct URLs and legacy `media_id` retrieval reuse the existing type-keyed `wework` file helper, not the configured instance ID. Unauthorized media can therefore leave stored bytes. Effectively isolated bindings still materialize through their current/bound Node; image blobs remain Main-owned.
- `ConnectionLoopAsync` subscribes, runs configured/default heartbeat and reconnect intervals, reassembles complete UTF-8 messages across fragments and routes message/event callbacks. It keeps a 100 MiB decoded-message limit. `disconnected_event` and subscription failure initiate the normal close handshake, with a thirty-second forced-close bound on that exact connection. A completed handshake reconnects earlier; an old close deadline cannot abort a successor. Callback work is observed independently of the receive loop so an awaited command ACK cannot block that same receiver. Status errors follow the [channel status contract](./dotnet-external-channels.md#channel-status-errors): a connection that cannot be opened and a rejected or unacknowledged subscription are "WeWork WebSocket", cleared by a successful subscription; an established connection that drops or is closed by the server, callback requests the listener rejects and `disconnected_event` handling are log-only. Network-level failures of text and file sends are "WeWork sending", cleared by a delivered message; per-message API rejections and local file problems are not.
- `SendCommandAsync` chains commands sharing a `req_id`; different request IDs may await ACKs concurrently. `RunAfterAsync` serializes actual .NET socket writes per connection, correlates same-ID ACKs, rejects nonzero error codes and bounds wire acquisition/write plus ACK waiting to ten seconds. Caller cancellation and stop also cancel queued/active writes. A cancelled live .NET send retires its exact socket before releasing the writer; other pending commands on that socket can therefore report closed rather than ACK timeout. Effects remain uncertain, with no replay, upload resume or fallback. Successor connections have independent writers, while request-ID chains retain serialization across settlement. Pending work is rejected on close/stop. This is a transient protocol ACK, not exactly-once delivery, an offline outbox or a cross-connection receipt guarantee.
- `StopAsync` closes timers, socket and callback admission, clears terminal response contexts and rejects pending ACKs without joining Router/send handlers. Pending ACKs receive their stopped outcome before receive cancellation can race the close path. Newly entering requests on a draining old Kestrel keep-alive connection are aborted; already-entered callback handlers are not joined or cancelled. Already-started effects keep their actual outcomes; this adapter introduces no universal lifecycle semaphore or handler-drain framework.

## Cards, structured progress and text routes

`WeWorkStreamAggregator.Begin` supersedes the conversation's previous active card before installing the latest card, including busy/queued input. Supersession retains substantive text as the visible answer, removes transient thinking/tool groups and finishes with the nonempty fallback when necessary. HTTP callbacks return initial snapshots and pull refreshes; WebSocket callbacks push initial/progress/final snapshots and best-effort old finals on their saved request IDs. Duplicate callback results reuse the original initial response rather than allocating another card.

`Apply` resolves explicit request stream binding before explicit webhook/latest-card selection. Ongoing Session output always resolves the latest unfinished card independently for each eligible attachment, not a queued turn's old stream ID. `ApplyProgress` retains call IDs, original tool names, per-status first-occurrence grouping, same-batch counts and text-delimited groups. The provider-neutral top-level producer supplies model-start and tool-batch start/finish facts; model text and running tools enter one native snapshot. Native `wait` is retained even though exact `wait` is silent in ordinary fallback. Unchanged snapshots are not pushed again. Finalization removes thinking but retains substantive process text and completed tool status inside the fold. The terminal appended text becomes the visible answer after `</think>`; a direct answer without process has no empty fold. Empty terminal completion uses the exact Source fallback. The canonical presentation contract is [the WeWork fold decision](#d-channel-wework-think-fold).

`aibot.streamThinkFrame` selects `open` by default (including unknown values) or `closed`. Open streaming frames begin with an unclosed `<think>`; closed streaming frames include the pair. Frame assembly reserves tag overhead and up to 1,000 bytes of answer room before truncating process content, retaining the closing tag and a visible answer body. Empty tool groups occupy no folded content.

Stream state expires after fifteen minutes. Callback refresh polls touch unfinished cards before returning them; finished-card polls do not prolong their TTL. Default content budget is 20,000 bytes, configured budgets clamp to 20,480 and truncation does not split Unicode scalars. The fixed truncation marker is kept even for exceptionally tiny requested budgets. Progress, stream IDs and response URLs never enter history, queues, catalog, tool context or Worker metadata.

`SendTextAsync` priorities are explicit stream binding; explicit nonempty webhook override; latest unfinished card; one terminal latest `response_url`; enabled WebSocket proactive Markdown; legacy webhook. A request reply carrying both explicit stream and webhook retains stream priority. Terminal context is removed before awaiting its attempt, so a newer callback survives; failure does not reuse or cross-route it. Ordinary proactive/direct sends do not consume terminal context. Finished/expired cards use the existing proactive route without recovery. Native-active targets skip ordinary progress decoration/fallback; other conversations retain their configured ordinary progress. Fold tags are stripped case-insensitively only after passive aggregation is bypassed, for actual legacy text/Markdown, terminal `response_url` and WebSocket proactive text routes. Suspended lifecycle delivery does not close or mutate the card: the resumed owner updates the same local card until a real terminal ending, supersession or expiry. No card ID is persisted.

## Media and partial effects

`SendFileAsync` selects explicit legacy override, otherwise enabled WebSocket, otherwise legacy-only delivery. WebSocket upload validates a regular file and the 50 MiB protocol cap, hashes sequential bytes, sends init with filename/type/size/chunk count/MD5, then zero-based sequential 512 KiB chunks and finish. Required `upload_id`/`media_id` ACK fields are validated. Zero-length files retain one empty chunk. An optional caption is a separate same-route Markdown message after upload and before proactive image/file send. There is no chunk retry/resume/cache or WebSocket-to-webhook fallback after an ambiguous failure.

Legacy image delivery sends Base64/MD5. Generic files use the legacy multipart upload and returned media ID. Captions retain their existing before-media order. Legacy webhook posts preserve up to three conditional attempts with one/two-second backoffs for network, server or API-error outcomes, but not ordinary HTTP client failures; upload and terminal `response_url` do not gain those retries. Explicit tools await actual errors through the shared direct/unified/native send owners; ordinary automatic text remains fire-and-forget and generated images retain their separate awaited contract.

## Design decisions

### D-channel-wework-think-fold

[2026-09-21] A WeWork passive stream card presents its process and its answer as one folded card: process text and tool lines stay inside the `<think>` region and the final answer is the visible body after the closing tag. The adapter owns that split; the runner/delivery boundary only classifies how a turn ended.

A turn ending must say whether it is terminal or suspended. The committed-final delivery carries `suspended` (alongside `response`, `error`, and `empty-final`) for a turn that ends because it is waiting — an explicit `wait`, a handoff `waitForReply`, a deferred queued input, or a managed tool-step yield — and the adapter keeps the active card open for it, so the resumed turn appends to the same fold across canonical turns without any persisted card state or serialized stream ID. Every terminal ending still closes the card: a real answer closes it with that answer as the body, while a user Stop, a fenced terminal error, and retry exhaustion close it through the ordinary empty-final lifecycle and its legal non-empty fallback. A newer inbound turn supersedes and closes the previous card with its substantive text still visible. A card with no terminal ending is reclaimed by the adapter TTL, whose window each refresh poll restarts, or by the existing proactive route once its local state is gone.

Fold marking and tag stripping are one-way adapter concerns. Folded frames never exceed the platform byte limit, and frame assembly reserves room for both tags before truncating process content, because a truncated closing tag would leave the card permanently collapsed. Nothing is ever placed before the opening tag, because the platform drops it. Content that leaves the passive route — proactive Markdown, WebSocket `aibot_send_msg`, and terminal `response_url` — has fold tags stripped, since those routes render them literally. The frame shape itself (a complete pair in every frame versus a pair closed only by the final frame) is one adapter configuration choice, and it is the sole determinant of the card's folded label: the platform derives the running, finished, and deep-thinking titles from whether the first frame closes the pair and from the update that first introduces the closing tag. The default keeps the pair open until the final frame, because a closed first frame cannot produce the running label at all.

### D-channel-wework-aibot-proactive-delivery

[2026-09-08, updated 2026-09-21] When WeWork AIBot WebSocket mode is enabled, ordinary proactive
`sendMessage` and `sendFile` delivery use the existing long connection even if
the same channel also has a legacy group webhook URL. An explicit per-call
`webhookUrl` remains on the legacy text/image/file path, including inbound
replies already bound to a native webhook URL; legacy-only configuration is
unchanged. Without an explicit stream ID, that webhook override also bypasses
automatic latest-card selection; a request-level reply carrying both an explicit
stream ID and webhook URL retains its explicit stream binding. Adapter-local latest stream-card replies and terminal HTTP `response_url` replies
retain their dedicated routes before this proactive selection. A selected
WebSocket route never falls back to the webhook after an error, because timeout
and disconnect outcomes can be ambiguous. Proactive WebSocket text uses the
supported Markdown message body and preserves target/chat-type routing.

WebSocket media uses the official `aibot_upload_media_init` → zero-based
`aibot_upload_media_chunk` sequence → `aibot_upload_media_finish` commands,
with raw 512 KiB chunks and at most 100 chunks. Zero-based indices follow the
official SDK's executable upload loop; its contradictory type comment is not
the wire behavior used here. The adapter hashes and reads sequential chunks,
requires valid `upload_id` and `media_id` ACK fields, then sends the resulting
image/file through proactive `aibot_send_msg` to the resolved conversation.
An optional caption is a separate proactive Markdown message on that same route
after local validation/upload, never a generic text fallback or an update to
an existing callback stream card. There is no retry, outbox, resume, receipt,
or cross-route duplicate-delivery mechanism.

## Verification and limits

`WeWorkCallbackTests` qualifies the configured callback listener, conditional signatures, XML/JSON, passive encryption, refresh and deduplication through real Router ingress. `WeWorkSocketTests` exercises subscription, fragmented callbacks, heartbeat, request-ID ACK sequencing, timeout and reconnect. `WeWorkBoundedSocketTests` stops reading a real connection while concurrent file chunks write; it checks deadlines, cancellation, stop and a healthy non-replaying successor.

These fixtures do not qualify real WeWork accounts, vendor permissions/entitlements, external callback reachability or live delivery. QQ, Main TUI and the final default Main/service cutover remain outside this adapter.

`WeWorkSocketTests`, `WeWorkBoundedSocketTests` and `WeWorkCallbackTests` exercise synthetic local transport peers. Live vendor entitlements and externally reachable callbacks require separate qualification.

Webhook, callback reply and media upload POSTs use headers-only completion. Non-success status needs no body; successful JSON acknowledgements allow 8 MiB, far above IDs and callback status fields.
