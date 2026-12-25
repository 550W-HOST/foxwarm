# Unit: WebUI history, Session list, and bounded replay routes

Files: `dotnet/Foxwarm/Sessions/SessionListQueries.Scope.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.History.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiContinuousHistory.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiTurnIndex.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiSessionFind.cs`, `dotnet/Foxwarm.Tests/Storage/SessionFindTests.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs`

## Purpose

Serves bounded Session history/replay, list/search/pagination, architecture/tree, and current-history status routes from the correct JSON/catalog/Archive boundaries.

## Stable methods and callers

For the file backend, `/sidebar`, `/children`, `/group-pages`, `/by-id`, `/descendant-activity`, `/architecture`, `/search`, `/descendants/{id}`, `/archived`, `/topics`, the `POST /seen` result check and [`/api/sessions/{id}/subtree`](./webui-simple-mode.md#api) capture model settings first, then use one [catalog WAL snapshot](./session-catalog-schema.md) plus one copy of the live overlay and its sequence for the complete bounded projection. They release the snapshot before JSON serialization or network backpressure can hold a checkpoint open. The snapshot supplies presentation data only; member binding and row authorization still check current access against the live catalog. Hosted Postgres uses its existing query scopes.

These reads never wait for the catalog writer gate, so a slow or queued mutation does not delay them and they do not delay it. The subtree view, for administrators and members, reads every presentation first and closes its snapshot before loading owners for their open requests; a member's access to each of those Sessions is checked again after its owner loads.

History routes use `SessionRuntime`/Archive context readers for exact owner/history operations and return explicit `VECTOR_DISABLED` for unsupported Vector-backed history. List routes await `SessionListQueries`, which uses `SessionCatalog.Page`, `Children`, `Scopes`, and bounded replay helpers; they do not hydrate cold catalog members or rebuild active history from Archive.

## Contract and side effects

[Member access](./dotnet-access-identities.md#browser-route-classification) builds the authorized forest from light catalog rows, cutting inaccessible parents before sorting, grouping, counting or paging. Only returned rows are projected. Metadata ranking uses only work rows; history search passes their current and historical identities to retrieval before limiting hits. Exact Session windows require work. `GET /api/history/status` exposes only the search capability.

Semantic history/queue/wait comes from active Session authority; identity/topology/presentation/list summaries come from Main catalog; immutable Archive is read-only context/audit. The Debug file route resolves encoded Session IDs through the same raw-target/catalog helper as other Session routes, so ordinary Agent-qualified IDs and aliases locate the real authority file. Pagination/cursor/agent-scope limits are validated before SQL/read work. A missing authority for an already cataloged Session remains an admission integrity error, not an empty replay.

For [ACP](./session-acp-runtime.md#rolling-transcript), `/history` marks the recent snapshot with `windowedHistory` and `hasEarlier`. `WebUiContinuousHistory.ReadAcp` serves the same `/history/continuous` cursors, merging only authorized older ranges and current active rows, returning the rewrite version and probing one extra visible row. The turns route normalizes the catalog runtime with `ExternalRuntimeState.Current` before checking surviving membership, admitting a cold ACP owner even when the first read after upgrade is a turn request for a legacy `claude-code` row. Scoped image URLs retain their exact Archive sequence proof. Independent Archive search and inspection still read originals.

For native Sessions, `GET /api/sessions/{id}/history/continuous` resolves the live Session/alias, captures the ordinary snapshot's latest sequence, and calls `WebUiContinuousHistory.Read` on the existing effective Archive reader. Initial/latest and exclusive `beforeSeq` pages read descending; exclusive `afterSeq` reads ascending. Pages contain at most 100 original messages in ascending order, with canonical sequence/timestamp, optional first/last sequence, and direction-relative `hasMore`. One bounded one-record probe determines continuation without counting or materializing the whole Archive. Cumulative fork caps and Archive identity resolution remain storage-owned. Duplicate/unknown/invalid query values and mixed directions fail before paging. After normal image materialization the route rechecks the live catalog binding. It never updates active history, realtime frontiers, Vector state, or a persisted watermark. Canonical consumer semantics: [continuous Chat history](../threads/archive-and-recall.md#d-webui-continuous-chat-history).

`GET /api/sessions/{id}/history/turns` serves the [Conversation turn scrollbar](./webui-chat-viewport.md#d-chat-conversation-turn-scrollbar). For native Sessions it is a presentation read on Main: it resolves the route through the catalog (scoped identities bind and require the requested ID as for other browser routes) and reads the effective Archive with `ArchiveReader`, without hydrating the Session owner; a resident owner's last committed seq bounds it like continuous history. `WebUiTurnIndex.Read` returns one page, `{turns: [{seq, timestamp, kind, preview}], latestSeq, hasEarlier}`: at most `limit` turns (default 500, maximum 2,000), oldest first, the newest ones after an optional exclusive `afterSeq` and before an optional exclusive `beforeSeq`. It walks effective `user`-role rows backwards (`IArchiveSession.ReadEffectiveInputMessagesDescending`, a role-filtered descending range read per lineage part, in growing batches) and stops at one turn more than the page; that extra turn sets `hasEarlier`. The last seq comes from one index probe per lineage part (`EffectiveLastMessageSeq`), not a row count, so a page costs about the same in any Session length. A turn is a committed, model-visible input that `TurnInitiator.FromInput` classifies, after skipping leading self-closing framing (opening tags, channel mode, time notices): a person's input (WebUI sender, console, unwrapped, any channel sender) is `user`; Task notifications, inter-agent deliveries and inbound MCP or webhook input are `incoming`; ToolScript self-sends, timers, triggers, background notices and compaction rows are not turns. `preview` is the input's own words (wrapper bodies and text, framing tags and [quotes](./webui-message-quote.md) removed, whitespace collapsed, at most 160 graphemes). No index or cache is kept (user decision 2026-12-04: the tail page for 0.10.0, a derived turn table later). Measured on synthetic Archives with one turn per 8 rows, as in a long real Session: the tail page (500 turns, about 110 KiB) takes about 35–50 ms at 20,000, 80,000 and 160,000 rows, while the whole index takes about 130 ms, 350 ms and 750 ms (550 KiB, 2.2 MiB and 4.4 MiB); a 2,000-turn page takes about 75–105 ms and 440 KiB. The default covers the nearby window of a 2,560px rail (311 turns) with half a window to spare. The browser reads the tail page once per Session, extends it locally and asks for earlier pages only when the rail needs them.

### Find route

`GET /api/sessions/{id}/history/find?query=…&view=conversation|detailed&beforeSeq=…` serves [Find over the whole Session](../modules/webui-timeline.md#d-webui-find-whole-session). It has the binding, scoped access and recheck of `/history/continuous`, and answers `{matches, examined, nextBeforeSeq}`: sequences, newest first, never text.

- **Rows.** `WebUiSessionFind` reads what the Chat can show: the current context's rows with their current content, and Archive originals under its CTX-BLOCKs, resolved to message-backed blocks through `EffectiveBlockTopology`. ACP uses `AcpHistory.Page`. Cleared and deleted history isn't read.
- **Text.** Literal and case-insensitive, on the source text or on it without emphasis and code marks. `conversation` covers people's, other Sessions' and the assistant's words, and messages sent to Sessions; `detailed` adds reasoning, tool arguments and results, and runtime notices. Framing tags, field names, senders and provider metadata are never matched.
- **Bounds.** A request examines at most 2,000 messages and returns at most 500 matches; `nextBeforeSeq` continues. It reads sequence ranges of 200 through `ReadEffectiveMessagesRange`, whose cost follows the range and not the Session, so SQLite and PostgreSQL share the matcher, and an aborted request stops between messages. No table, column or index was added.

`SessionFindTests` runs on both Archives.

### Message projection

All message-bearing routes use [WebUI message transport](./webui-message-transport.md), including both CTX expansion copies, exact Archive `messageJson`, Debug history/queue, continuous pages and Vector search source messages. Projection does not alter the Archive or saved Session file. Debug additionally reuses `WebUiContract.SanitizeQueuedPreviewParts` for known `queue[].parts`, bounding their top-level text/system/thinking and omitting inline attachments. Prebuilt `queue[].message` retains the ordinary message projection; arbitrary nested tool/user data is not treated as queue text.

History search source messages and exact/earlier/later viewer windows use the [History-specific hosted display projection](./webui-message-transport.md#history-hosted-display-projection). Ordinary Chat, continuous history, exact Archive reads and Debug retain hosted replay metadata after the ordinary WebUI projection.

`/api/session-list/search` ranks catalog search rows (`SessionSearch`) and projects only the requested page; it takes `offset`, `agent` and `scope=topics` and adds `total`, `matches` and `parentNames`. `/api/history/search` takes `view=full|compact` and `scope=topics`, adds each source's anchor and snippet, and passes the request's cancellation to the Vector search and Archive reloads. `/api/history/window` also takes `target=B#N`, answering with the block's card and its original range. Both contracts are canonical in [global search](./webui-global-search.md#backend-contracts). The model-facing `session` list keeps the [Unicode lowercase](./session-domain.md#metadata-search-lowercasing) substring matcher.

## Design decisions

### D-webui-sidebar-preview-cursor

[2026-09-25] `/api/session-list/sidebar` omits `nextCursor` inside child previews at its final transport boundary. Root `nextCursor` and `/api/session-list/children` continuation cursors remain; internal child-preview queries and their other API consumers retain their DTOs.

### D-webui-channel-queue-preview

Queued content is returned as a separate render-only array in the normal history payload. It is not a second queue API and is never mixed into committed messages.

Current WebSocket clients also receive one queue-origin `history-append` delta containing the canonical appended rows and the same bounded queue-preview representation. Legacy SSE retains individual `message` frames. Queue previews remain presentation-only and inline attachment bodies are omitted.

## Tests

Session turn, catalog/query and original-App history tests cover the authority and consumer paths. `WebUiRealtimeRevisionTests` checks the missing-authority WebSocket boundary.

## Open Questions

- The turn index reads a page by walking `user`-role rows backwards from its upper bound, so the tail page is cheap in any Session, but numbering turns within the whole Session, the overview and the `all` range still need every turn, read in 2,000-turn pages. A derived per-Session turn table maintained with Archive writes (as the [activity index](./activity-index.md) does for tool rows) would give totals and positions without that read, and would avoid reading every page on the hosted database.
