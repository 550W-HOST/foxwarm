# Unit: WebUI history, Session list, and bounded replay routes

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.History.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiContinuousHistory.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiTurnIndex.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs`

## Purpose

Serves bounded Session history/replay, list/search/pagination, architecture/tree, and current-history status routes from the correct JSON/catalog/Archive boundaries.

## Stable methods and callers

History routes use `SessionRuntime`/Archive context readers for exact owner/history operations and return explicit `VECTOR_DISABLED` for unsupported Vector-backed history. List routes await `SessionListQueries`, which uses `SessionCatalog.Page`, `Children`, `Scopes`, and bounded replay helpers; they do not hydrate cold catalog members or rebuild active history from Archive.

## Contract and side effects

Semantic history/queue/wait comes from active Session authority; identity/topology/presentation/list summaries come from Main catalog; immutable Archive is read-only context/audit. The Debug file route resolves encoded Session IDs through the same raw-target/catalog helper as other Session routes, so ordinary Agent-qualified IDs and aliases locate the real authority file. Pagination/cursor/agent-scope limits are validated before SQL/read work. A missing authority for an already cataloged Session remains an admission integrity error, not an empty replay.

`GET /api/sessions/{id}/history/continuous` resolves the live Session/alias, captures the ordinary snapshot's latest sequence, and calls `WebUiContinuousHistory.Read` on the existing effective Archive reader. Initial/latest and exclusive `beforeSeq` pages read descending; exclusive `afterSeq` reads ascending. Pages contain at most 100 original messages in ascending order, with canonical sequence/timestamp, optional first/last sequence, and direction-relative `hasMore`. One bounded one-record probe determines continuation without counting or materializing the whole Archive. Cumulative fork caps and Archive identity resolution remain storage-owned. Duplicate/unknown/invalid query values and mixed directions fail before paging. After normal image materialization the route rechecks the live catalog binding. It never updates active history, realtime frontiers, Vector state, or a persisted watermark. Canonical consumer semantics: [continuous Chat history](../threads/archive-and-recall.md#d-webui-continuous-chat-history).

`GET /api/sessions/{id}/history/turns` serves the [Conversation turn scrollbar](./webui-chat-viewport.md#d-chat-conversation-turn-scrollbar). It is a presentation read on Main: it resolves the route through the catalog (scoped identities bind and require the requested ID as for other browser routes) and reads the effective Archive with `ArchiveReader`, without hydrating the Session owner; a resident owner's last committed seq bounds it like continuous history. `WebUiTurnIndex.Read` reads only effective `user`-role rows (`ReadEffectiveInputMessages`, a role-filtered range read per lineage part) after an optional exclusive `afterSeq` and returns `{turns: [{seq, timestamp, kind, preview}], latestSeq}`. A turn is a committed, model-visible input that `TurnInitiator.FromInput` classifies, after skipping leading self-closing framing (opening tags, channel mode, time notices): a person's input (WebUI sender, console, unwrapped, any channel sender) is `user`; Task notifications, inter-agent deliveries and inbound MCP or webhook input are `incoming`; ToolScript self-sends, timers, triggers, background notices and compaction rows are not turns. `preview` is the input's own words (wrapper bodies and text, framing tags removed, whitespace collapsed, at most 160 graphemes). No index or cache is kept: measured on a synthetic 80,000-row Archive with 1,510 turns, a full read takes about 100 ms and an incremental `afterSeq` read about 13 ms; the browser reads the full index once per Session and extends it locally.

All message-bearing routes use [WebUI message transport](./webui-message-transport.md), including both CTX expansion copies, exact Archive `messageJson`, Debug history/queue, continuous pages and Vector search source messages. Projection does not alter the Archive or saved Session file. Debug additionally reuses `WebUiContract.SanitizeQueuedPreviewParts` for known `queue[].parts`, bounding their top-level text/system/thinking and omitting inline attachments. Prebuilt `queue[].message` retains the ordinary message projection; arbitrary nested tool/user data is not treated as queue text.

History search source messages and exact/earlier/later viewer windows use the [History-specific hosted display projection](./webui-message-transport.md#history-hosted-display-projection). Ordinary Chat, continuous history, exact Archive reads and Debug retain hosted replay metadata after the ordinary WebUI projection.

Metadata search normalizes queries and candidate fields through the [Unicode lowercase owner](./session-domain.md#metadata-search-lowercasing), retaining substring matching and original metadata.

## Design decisions

### D-webui-sidebar-preview-cursor

[2026-09-25] `/api/session-list/sidebar` omits `nextCursor` inside child previews at its final transport boundary. Root `nextCursor` and `/api/session-list/children` continuation cursors remain; internal child-preview queries and their other API consumers retain their DTOs.

### D-webui-channel-queue-preview

Queued content is returned as a separate render-only array in the normal history payload. It is not a second queue API and is never mixed into committed messages.

Current WebSocket clients also receive one queue-origin `history-append` delta containing the canonical appended rows and the same bounded queue-preview representation. Legacy SSE retains individual `message` frames. Queue previews remain presentation-only and inline attachment bodies are omitted.

## Tests

`SessionTurnTests.cs`; `SessionCatalogTests.cs`; `SessionCatalogPublicationTests.cs`; bounded replay/list route tests; `WebUiAdjacentProjectionTests` (owned HTTP queue/Debug and converter-to-Archive viewer display/preservation paths), `WebUiMessageTransportVectorTests` (real local Vector History search display projection). `WebUiTurnIndexTests` covers turn classification and previews, the incremental route and its validation, and an opt-in large-Archive measurement (`FOXWARM_TURN_INDEX_BENCH=<messages>`); `WebUiSenderTests` checks a scoped identity reads the same index. `WebUiContinuousHistoryTests` covers reopened cumulative fork pages, exact snapshot bounds, live aliases, image transport and invalid queries; `dotnet/Foxwarm.Tests/Fixtures/snapshots/continuous-history.json.gz` restores original rows recorded from the TypeScript persistence APIs for `packages/webui/test/mainHostContinuousDownloads.e2e.mjs`, which qualifies real compaction, earlier/newer/reconnect/restored-window reads and an archived image in the built original App.

## Open Questions

- A database-backed hosted mode ([storage context](./storage-context.md)) would serve the turn index from its own Archive store. The per-request scan of a Session's `user`-role rows is cheap on local SQLite but would be a large remote read there; a derived per-Session turn table maintained with Archive writes (as the [activity index](./activity-index.md) does for tool rows), or a cache keyed by the last indexed seq, would keep it bounded.
