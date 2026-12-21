# Unit: WebUI realtime event publisher

Files: `dotnet/Foxwarm/Channels/WebUi/WebUiRealtime.cs`
Secondary files: `dotnet/Foxwarm/Channels/WebUi/WebUiContract.cs`

## Purpose

Publishes authenticated Session/message/tool/task/list/presentation/terminal events with revision/ack and bounded subscriber lifecycle to React WebUI clients.

## Stable methods and callers

`WebUiRealtime` registers/removes WebSocket subscribers, emits typed event envelopes, tracks per-subscriber revision/ack/backpressure, and closes stale/broken clients. `HttpServer`/`WebUIChannel` supply auth and route/session dependencies; SessionManager, SessionRuntime, TaskService, TerminalRegistry, and Code services invoke event hooks after their own state transitions.

## Contract and side effects

Realtime is a notification/projection boundary, not Session authority. Committed-message and queue-batch envelopes use [WebUI message transport](./webui-message-transport.md); transient argument cadence and flush ordering remain [exact-owner responsibilities](./session-turns.md#transient-presentation-and-failure-feedback). A stream delta or task event may arrive before a later durable JSON/catalog publication; revision barriers and bounded initialization buffering let the browser reconcile rather than treating every event as committed history. Subscriber failure is isolated from the owner/save lane.

The send boundary serializes the image-projected DOM directly to an owned UTF-8 byte array, retained until that send completes. Its local options retain the prior `JsonNode.ToJsonString` writer depth of 1,000 rather than introducing the serializer's 64-level default. Scoped projection still precedes encoding; revision/topic and access checks still run at the serialized send gate. Queue accounting measures pre-projection JSON independently from direct in-flight send bytes; the two representations do not share a buffer or byte count.

Subscribed list events enqueue the affected canonical ID at their ordinary position in the socket output queue. The pump awaits the row projection before the following invalidation and checks the subscription revision again at send. The rendered row counts toward the queue while it is being sent. A failed live projection logs the cause and closes that subscriber. Initial snapshots and buffered events retain the applied barrier.

Scoped clients retain role-safe state/message projections and current exact/Agent bindings across initial snapshots and queued sends. On an account socket the [connected frame](./webui-realtime.md#wire-protocol) carries the admitted role and, for guests, a current catalog projection of their Session IDs. Catalog/log subscriptions for guests are rejected; affected credential/scope changes and stale canonical moves close only those connections. The [shared access unit](./dotnet-access-identities.md) owns the authority and revocation contract.

A superseding subscription initialization retains already-buffered live events only for subscriptions still present in the new union. The final flush rechecks both that union and the exact Session owner. A captured admitted owner must still match; an event produced before cold admission instead matches the exact owner admitted by that initialization, so registered channel sends are not lost merely because their target was cold. Only a still-current admitted owner can receive either form. The publisher sends retained events after state/draft snapshots and before `subscriptions-applied`. Removed subscriptions, replaced owners, stale initialization tasks and stale queued revisions do not revive old replies. The initialization buffer has the same 1,000-event bound as the TypeScript hub; it is not durable replay or command history. Scoped authorization remains enforced at the actual send boundary.

If initialization of the current subscription union fails, the server sends the revisioned `SESSION_STATE_UNAVAILABLE` error and initiates a WebSocket close handshake. Admission failures are attributed: one `error` frame per failing requested Session (at most 16) carries that requested ID as `sessionId`, so the browser can show the reason in the matching Chat; failures that cannot be attributed send a single frame without `sessionId`. `message` is one of a few product strings chosen from the failure kind (`This Session's data file is missing.`, `... can't be read.`, `... is damaged.`, `This Session is being deleted.`, or the generic `Session state could not be loaded.`); the precise diagnostic goes to Main's log with one line per failing Session, never into the frame. The whole union closes and reconnects; a superseded initialization must not close the newer revision. The pending receive remains active to complete the handshake, avoiding cancellation of the socket before the error reaches the peer. Shutdown and broken connections retain their existing cancellation behavior.

Administrator list subscribers also receive `timers-changed` after each committed timer store change, including recorded firing results; the event carries no timer data and System › Timers reloads through its HTTP route. `webhooks-changed` works the same way for webhook deliveries, handler progress and saved access changes, reloaded by System › Webhooks; its source coalesces it to at most one per second and raises none for requests that fail verification. Likewise `usage-changed` follows committed [usage ledger](../threads/llm-request-journal.md#d-llm-request-journal-usage-ledger) rows, coalesced to at most about one per second by `UsageOverview`; System › Usage and the status bar Total reload through `GET /api/usage`. [2026-12-21] `nodes-changed` follows `NodeConnectionHub.Changed` (connect, disconnect, pairing, approval, rename, removal, reissue) and carries no data; the WebUI rereads `GET /api/nodes`. Scoped clients cannot hold a list subscription, so they never receive these events.

The administrator-only file-backed Logs topic shares the same physical socket and sender, with an independent logical lifetime, reconnect cursor and bounded outbound backlog. It never enters the Session initialization pending list or restarts for an unrelated revision. The [managed Main Logs unit](./dotnet-webui-logs.md) owns reader/tail/producer behavior and queue accounting. Existing Session/list revision and queue policies remain unchanged.

The administrator-only `overview` topic follows the same lifetime rules: `overview: {id}` starts it behind the applied barrier, the same ID survives revisions, and replacement, omission or disconnect stops it, with stale queued frames dropped at the send gate. Its frames come from the Main-owned [live overview feed](./live-overview.md), which checks this socket's outbound backlog (512 KiB, like Logs) before each send and answers a full backlog with a gap and a fresh snapshot.

## Tests

`WebUiRealtimeRevisionTests` drives real WebSockets and verifies that a missing authority reports the affected Session in the error frame before the close handshake. `OverviewRealtimeTests` covers the overview topic's administrator-only rule and lifetime.

Session SSE streams share the hosted WebSocket lifetime allowance. Each SSE reader and each physical WebUI socket has a 64 MiB backlog (encoded data plus per-event overhead), large enough for image or multi-Session updates. A full queue closes only that subscription; a new subscription takes its baseline from the current owner. SSE queues never retain a history root. WebSockets charge initialization events as well as the live sender queue.
