# Unit: WebUI realtime transport

Files: packages/webui/src/realtime.ts, packages/webui/src/useConnectionNotice.ts, packages/webui/test/realtimeTransport.test.mjs
Secondary files: packages/webui/src/boundedSessionList.ts, packages/webui/src/components/SystemView.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/useChatConversationSync.ts

## Purpose

Owns the authenticated page-scoped WebUI WebSocket and the server-side multiplexing hub. Sidebar/list, Architecture, and every mounted Chat own logical subscriptions only; their count never creates additional physical WebUI realtime connections inside one browsing context.

## Browser transport

`WebUiRealtimeTransport` is a page singleton with injectable socket/timer dependencies for deterministic tests. It:

- maintains reference-counted list, per-session and optional Logs logical subscriptions;
- sends one complete, revisioned `set-subscriptions` snapshot containing the union of desired IDs;
- preserves requested-to-canonical mappings from `subscriptions-accepted` and filters bounded list deltas back to each logical consumer;
- reports registration to a new subscriber exactly once per physical socket generation, while reconnect registration reaches every retained subscriber;
- calls the page's `onConnected` once when the subscription union first reaches connected status. [Pending sends](./webui-chat.md#d-webui-send-failure) use this to recover across all Sessions, including those without a mounted Chat;
- fences stale socket generations and reconnect timers, uses bounded exponential backoff with jitter, and suspends cleanly across `pagehide`/`pageshow`. The delay returns to its initial value only when a subscription is accepted, not when the socket merely opens, so a server that keeps failing initialization is retried at growing intervals;
- delivers `error` frames with code `SESSION_STATE_UNAVAILABLE` to the Session subscription named by `sessionId`, or to every Session subscription when the frame names none (the whole subscription union is closing); list and Logs consumers never receive them;
- derives `/api/webui/stream` through `makeWebSocketUrl`, preserving deployment prefixes and WS/WSS selection.

Chat records such a frame's `message` and replaces its connection banner with the unavailable text plus that reason until the next accepted registration.

The banner doesn't report an ordinary opening: each Chat starts as `connecting` until its subscription effect reports the transport's status, and a page's first connection takes a moment. `useConnectionNotice` shows it at once for a lost or refused connection and after one second for a first connection still pending; once shown it stays through further attempts until connected.

`subscriptions-accepted` is the registration boundary: the server has installed subscriptions but has not yet emitted the asynchronous initial snapshots. The mounted Chat synchronization hook begins history at this point, preserving the register-before-history/live-event ordering contract. `subscriptions-applied` marks completion of initial snapshots and buffered events but does not re-bootstrap existing logical subscribers.

The browser sends its first subscription snapshot after receiving the server's `connected` frame, not merely on WebSocket open: WebUI identity authentication can still be asynchronous after the HTTP upgrade, so sending on open could arrive before the server installs its message handler.

Account and identity pages verify the browser login at reconnect because a failed WebSocket upgrade does not expose its HTTP status. Only a confirmed [login failure](./webui-login.md#d-login-cookie-ownership) leaves the page; a service interruption keeps the usual backoff.

## Server hub

`WebUiRealtimeHub` authenticates the HTTP upgrade, validates bounded subscription snapshots, canonicalizes aliases, and multiplexes existing WebUI payloads over one socket. A client update installs its session/list sets before loading snapshots; live events that arrive during initialization are buffered and emitted after the snapshot. A newer requested revision supersedes an in-flight older snapshot, preventing stale untagged payloads from reaching the browser.

The WebUI identity connection authenticates through the WebUI identity verifier and accepts subscriptions to the current canonical Session through either its current ID or a committed alias matching a stored WebUI identity binding. Guest list subscriptions, missing or ambiguous chat IDs, and subscriptions resolving outside the bound Session fail before installing ownership or sending snapshots. Members can subscribe to a scoped list. A moved Session may leave the member's scope. On registration, omit its mapping and return `session-deleted` for the original requested ID only; the other panes remain subscribed. If the Session moves during snapshot loading, that stale snapshot is discarded; when an active canonical subscription moves, the WebUI identity socket reconnects so the requested alias can resolve to the new current ID. WebUI identity credentials are rechecked on each subscription change and each keepalive; revoked/expired connections close and release ownership at the next check. Default authenticated WebSocket consumers retain their existing administrator behavior. The hub exposes focused broadcast methods for session payloads, bounded list deltas, and catalog invalidation. On a first Worker presentation subscription it awaits activation before loading the exact-owner model draft, closing the no-subscriber-to-snapshot gap. The full draft snapshot is sent before initialization-buffered deltas. It preserves first/last presentation-subscriber semantics when combined with legacy SSE clients in `WebUIChannel`. Close, error, send failure, initialization failure, and session deletion all release subscription ownership; a bounded pending-event queue prevents unbounded initialization growth.

## Wire protocol

Client message:

- `set-subscriptions` — positive `revision`, `sessionListActive`, `sessionListIds`, `sessionIds` for technical views, optional `conversations: [{ sessionId, projection, expanded }]`, optional `logs: { id, cursor?: { fileId, offset } }` and optional `overview: { id }` (administrator connections only).

Server messages:

- `connected` — authenticated physical socket exists. For [account logins](./hosted-accounts.md#tenant-http-api) it also supplies the current `role` and, for guests, the current canonical `sessionIds`. Configured guests use `role: webui` with the same `sessionIds`. Members (including configured identities) receive their `agents` and `sessions`. A change into, out of or within a member grant reloads the Workbench so mounted views and previously loaded data are discarded. The authenticated root watches this frame on the same socket, even with no resolvable shared Sessions, so reconnecting after a grant edit can switch roots or refresh the guest selector without a new login;
- `subscriptions-accepted` — requested/canonical maps are installed for this revision;
- existing `session-list-delta`, `sessions-updated`, `session-state`, `session-event`, `message`, `typing`, and `session-deleted` payloads, with `sessionId` on session-scoped envelopes;
- `model-stream-snapshot` — exact-owner cumulative transient draft with stream/iteration/sequence watermark, server `startedAt`, existing outer `llmRequestId`, and optional indexed Responses `parts`, or `draft:null`; following live events carry the same request identity and inclusive sequence coverage ranges so the browser can distinguish Worker coalescing from presentation loss and reconcile exact canonical history rows;
- `conversation-start` — Session state, bounded queue preview, `projection`, `historyVersion` and `latestSeq` at registration. At the same sequence an idle registration can supersede a running clock in the opening HTTP response. Retained projections may also carry the same suffix and tail fields as a patch, relative to the last successful write. A delivery change can replace the queue without advancing the history sequence. The projection is the same ordered display query as HTTP, excluding cursor, tail and confirmation parameters. An expanded live subscriber requests a detailed draft for that projection. Session resolution covers the union, and the page dispatches technical and projected messages only to their respective handlers;
- `conversation-patch` — `baseSeq`, `latestSeq`, `historyVersion`, changed top-level state fields and optional `removed` field names since this revision’s previous state (runtime state travels together), optional control `tail`, `turns`, and optional replacement `rows`. Replace the suffix after `after`; absent `after` means a fresh tail window. Absent rows leave the window alone. `keepReasoning`, `keepTool` and `keepPreview` carry over the previous state’s unchanged UI summaries. A gap, changed history version or reconnect reconciles against HTTP. An in-place retry edit can replace the suffix at the same sequence. [Display reads](./webui-chat-loaded-rows.md#http-and-live-projection-order) retain their cursor and merge intervening suffixes before trimming, even on initial load or an exact jump. See [feed ownership](./dotnet-webui-realtime.md#conversation-subscriptions);
- `subscriptions-applied` — snapshot plus buffered-live initialization completed;
- `logs-snapshot`, `logs-delta`, `logs-gap`, `logs-reset`, and `logs-error` — independently cursor-addressed optional logger-file frames with a logical `logsId`;
- `overview-snapshot`, `overview-delta` and `overview-gap` — the [live overview feed](./live-overview.md#subscription-and-frames) with a logical `overviewId`; the client delivers only frames of its current ID, and every Overview on the page shares one topic whose ID a new subscriber renews;
- `protocol-error` — invalid subscription or initialization failure; the connection is then failed rather than left partially initialized.

Reconnect does not require durable event replay. The client resends its complete subscription set, list consumers run their bounded refresh scheduler, and Chat runs its existing history reconciliation.

Logs starts after ordinary subscription initialization and does not enter the Session pending-event queue. An unchanged Logs lifetime survives unrelated subscription revisions; reconnect sends its last file/byte frontier. Full fixed-file, bounded catch-up and topic-only gap semantics are canonical in [WebUI Logs](./webui-logs.md#live-contract). Channel stop disposes hub clients and their log subscriptions.

## Compatibility

`/api/sessions/:sessionId/stream` is a public SSE endpoint that delivers the ordinary WebUI state and committed `message` envelopes. Current WebUI components do not construct `EventSource`; per-Session SSE does not participate in the page connection-budget guarantee. The obsolete global Session-list SSE route is retired: refreshable WebUI consumers use the multiplexed WebSocket rather than an additional compatibility transport.

Initial Session SSE delivery is `connected`, `session-state`, and a `session-event` carrying `tool-call-snapshot`, followed by subscribed live events. The initial state is already a JSON object and goes directly to `SendSse`, which owns final image projection and JSON writing; it must not invoke the default reflection serializer first.

## Tests

- Browser transport tests prove unavailable-state routing and that reconnect delay grows across failed initializations and resets on acceptance, N logical consumers use one socket, disjoint list deltas remain isolated, later subscribers bootstrap on an already-open socket, reconnect resubscribes the union, and dispose fences stale callbacks.
- Hub tests cover authentication, alias resolution, snapshot-before-buffered-live ordering, superseded revisions, cleanup, and the real HTTP WebSocket upgrade path.
- Chat browser fixtures use the revisioned WebSocket handshake and preserve register-before-history behavior across reconnect.
- The static [WebUI demo](./webui-demo.md) replays recorded `session-state`, `tool-call-snapshot` and `model-stream-snapshot` frames through a browser stand-in for this handshake; its e2e test fails if the WebUI's subscription use outgrows what the stand-in answers.

## Canonical ownership

The cross-module rationale and ordering contract are canonical in [D-webui-multiplexed-realtime](../threads/streaming-pipeline.md#d-webui-multiplexed-realtime).
