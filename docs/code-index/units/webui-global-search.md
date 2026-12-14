# Unit: webui-global-search

Files: packages/webui/src/globalSearch.ts, packages/webui/src/components/GlobalSearchPalette.tsx, packages/webui/src/i18n/en/globalSearch.ts, packages/webui/src/i18n/zh-CN/globalSearch.ts, packages/webui/test/globalSearch.test.mjs, packages/webui/test/mainHostGlobalSearch.e2e.mjs, dotnet/Foxwarm/Sessions/SessionSearch.cs, dotnet/Foxwarm/Sessions/HistorySearchSnippet.cs, dotnet/Foxwarm.Tests/Sessions/SessionSearchTests.cs, dotnet/Foxwarm.Tests/Vector/VectorHistorySearchViewTests.cs
Secondary files: packages/webui/src/App.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/HistorySearchView.tsx, packages/webui/src/workbenchShortcuts.ts, packages/webui/demo/src/mock.ts, dotnet/Foxwarm/Sessions/SessionListQueries.Summaries.cs, dotnet/Foxwarm/Sessions/SessionManager.Catalog.cs, dotnet/Foxwarm/Sessions/SessionManager.VectorHistory.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.History.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Setup.cs, dotnet/Foxwarm/Vector/VectorService.cs, dotnet/Foxwarm/Vector/VectorChild.cs, dotnet/Foxwarm/Vector/VectorRecall.cs, dotnet/Foxwarm/Vector/VectorRawWindow.cs

## Purpose

One search box for the administrator workbench: a quick search palette that finds Sessions as you type, resolves exact message references and searches message content on request, then opens the result in place (a Session's Chat, at the message when there is one). It replaces the desktop sidebar's Session filter and the Search entry of the navigation row; the History search tab remains the full results view.

## Design Decisions

### D-webui-global-search

[2026-12-14] User decision: the global search design's direction A (palette plus Search tab), with every open question answered as the design recommended.

**Decided scope.**
- One box. Desktop opens a centered palette from the Session list's search field, the collapsed rail's Search button and Ctrl+K (Cmd+K on Apple platforms; not Ctrl/Cmd+P). Opening it never moves panes, tabs or the tree.
- Sessions match as you type (ranked metadata search). Message content is searched only on request (Enter on the action row, or Ctrl/Cmd+Enter), never per keystroke: each search costs an embedding request and a full Vector search. No literal search across all messages in v1; Find in Chat covers the open Session.
- Exact references resolve as you type: `msg#N` and `msg#N-M`, alone (the focused Chat's Session) or after a Session ID or alias, and the copied form `sessionId=<id> msg#N`.
- Enter opens the highlighted row; with no Session match the first row is the message search action, so Enter searches.
- A message hit or reference opens its Session at the message (the timeline scrolls there and highlights it); where the timeline can't show it, the History tab shows the reference.
- The desktop Session tree no longer filters in place. Row actions on results, if needed later, come to the palette instead of bringing the filter back.
- The empty box lists recent Sessions (browser-local), so Ctrl/Cmd+K, Enter returns to the previous Session.
- Later phases of the same decision: the Search tab replacing the History tab (one box, live Sessions, scope chips, Open at message, `B#` and Task ID references), then the mobile Search tab (the Sessions page's search circle becomes its shortcut) and Simple mode (topics and conversations, no IDs). Task IDs are the only further source in v1; Agents, commands and settings, Task titles, Nodes and files are not. Code's embedded Session sidebar keeps its filter.

**Built so far.** The backend groundwork and the desktop palette. The mobile Session list and Code's embedded sidebar keep their filter (they don't pass `onOpenSearch`); the mobile Search tab and the History tab are unchanged apart from the hand-off below.

**Access.** Administrator only: the palette belongs to the workbench, whose routes (`/api/session-list/*`, `/api/history/*`, `/api/setup/status`) refuse scoped WebUI identities; the identity root has neither the field nor the shortcut. The palette grants nothing: every open goes through the ordinary routes.

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `GlobalSearchPalette` | components/GlobalSearchPalette.tsx | The palette: combobox input, grouped listbox (Go to, Recent, Recent searches, Sessions, Messages), keys, states. Mounted by App while open, portaled to the body as a modal dialog |
| `parseMessageReference(text)` / `formatReferenceRange(ref)` | globalSearch.ts | The reference grammar above; null for anything else |
| `markTerms(text, query)` | globalSearch.ts | Runs of text with each query term marked, case-insensitively |
| `searchSessions` / `searchMessages` / `readSessionsById` / `messageExists` / `readMessageSearchState` | globalSearch.ts | The composed routes: ranked Session search with `offset`, compact History search, by-ID resolution, a reference probe through `/history/window`, and `capabilities.historySearch.state` |
| `readRecentSessions` / `recordRecentSession` / `forgetRecentSessions` / `readRecentSearches` / `recordRecentSearch` | globalSearch.ts | Browser-local recents: 12 Session IDs (`foxwarm_recent_sessions_v1`), 3 message queries (`foxwarm_recent_searches_v1`) |
| `requestMessageReveal(sessionId, seq, onUnavailable)` / `useMessageRevealRequests(ids, ready, reveal)` | globalSearch.ts | Asks a Session's Chat to reveal a sequence, also a Chat that mounts later (a request older than 20 s is dropped) |
| `SessionSearch.Rank(rows, query)` | Sessions/SessionSearch.cs | Ranked metadata match with the field that explains it |
| `SessionManager.SearchRows()` | Sessions/SessionManager.Catalog.cs | Every cataloged Session's search fields from one catalog read, resident owners overlaid, without projections |
| `SessionListQueries.Search(query, limit, offset)` | Sessions/SessionListQueries.Summaries.cs | Ranks, then projects only the requested page |
| `HistorySearchSnippet.For(message, query)` | Sessions/HistorySearchSnippet.cs | A plain excerpt of a hit's anchor message around the first query token, and its speaker |

## Behavior

**Palette.** 640 px wide (window − 32 px when narrower), 64 px from the top, over a lightly dimmed backdrop; a press on the backdrop closes it. Esc closes and returns focus where it was; Ctrl/Cmd+K inside it closes it too. Opening a result closes it without restoring focus. The sidebar field is a button: click or Enter opens the palette, and a printable key opens it with that character typed.

**Groups and rows.** With an empty box: Recent (up to 5 Sessions opened before the current one, resolved through `/session-list/by-id`; IDs that no longer exist are dropped), then Recent searches. While typing: Go to (a resolved reference), Sessions (6 ranked rows, `n matches`, then `Show n more sessions`, which appends pages of 20), Messages (the actions `Search messages for “…”` and `Search “…” in <current Session>`; after a search, up to 6 hits and `Show all results in Search`). A Session row shows the name with the query marked, the Agent tag, the matched value when the match isn't the name (ID, alias, Node, working directory, model), else its place (`Current session`, `in <parent>`), `Archived`, a busy indicator and the last activity. A message hit shows the Session name (its ID when unnamed), Agent, age, `CTX-BLOCK` for a summary hit, the reference (`msg#N` or `B#N`) and a two-line snippet, `You: …` when a person wrote it.

**Keys.** Up and Down move the highlight and wrap; the first row is highlighted, and arriving message results highlight their first hit. Enter opens the highlighted row; an Enter typed before the Sessions for the current text arrive waits for them. Ctrl/Cmd+Enter searches messages from anywhere; Alt/Option+Enter opens the History tab with the query (and the search's Session scope) and submits it. Tab stays in the input. IME composition is left alone. Typing drops message results and shows the actions again.

**Requests.** Session search is debounced by 120 ms, latest wins, with the previous request aborted. A reference is resolved after the same delay: its Session by ID or alias, then the message through `/history/window?target=msg#…`; the row appears only when the message exists, otherwise the group says why (no message, no such Session, no current Session). Message search runs at most once at a time per palette and aborts the previous one; closing the palette aborts it, which stops the server's work (below).

**Readiness.** `capabilities.historySearch.state` is `ready`, `starting`, `unavailable` or `off`. When off or unavailable the message actions are absent and a line says so; references still open. While starting, only the current-Session action stays, because an exact Session scope uses the bounded Archive fallback. An unreadable status leaves search available and lets the server answer.

**Opening.** A Session opens through `openChatTab`, as a Sidebar click does; the tree reveals it through the current-Session path. A message opens with `requestMessageReveal` and `openChatTab`. The Chat takes the request once its history is ready: Conversation view loads Archive pages around the sequence when needed (the turn scrollbar's `around` path) and scrolls that row to the top; Detailed and Grouped views reveal a message of the loaded active history (mounting the window around it) and otherwise report it unavailable, which opens the History tab with `sessionId=<id> msg#N` submitted. Either way the reached row gets the exec-link flash. Explicit navigation supersedes a pending viewport restore. A `B#` hit opens at its block's first original message.

**History tab hand-off.** `openSearchTab(query, { submit, sessionId })` reuses a blank History tab or creates one, sets its draft and bumps `submitNonce`, which makes `HistorySearchView` run that draft once. The History tab's own form, routes and results are unchanged.

## Backend contracts

**Ranked Session search** (`GET /api/session-list/search?q&limit&offset`, administrator). `q` 1–256 characters, `limit` default 50 and at most 100, `offset` default 0. The query splits on whitespace into at most 8 distinct terms; every term must match some field as a literal substring, ignoring case. Per term the best field scores: exact ID or alias 1000; display name exact 900, prefix 800, word start 700, substring 600; ID or alias prefix (the part after the Agent prefix included) 500, substring 400; Agent 350/300 (exact/substring); Node 250/200; working directory 180/150; effective model key 120/100; child model default 110/90. A row's score is the sum over terms, plus 300 when the whole query appears in the name, minus 150 when archived; ties go to the newer last message, then the ID. The response keeps `sessions` (projections of the requested page only), `hasMore` and `candidateCount`, and adds `total`, `matches` (`{ <id>: { field, value } }`, the best field over the terms) and `parentNames` (`{ <parentId>: displayName }` for the page's parents). Rows come from `SearchRows`, so a request reads the catalog once and projects at most `limit` Sessions; it no longer builds every Session's presentation. The Tasks `SessionSelector` gets the same ranking. The model-facing `session` list `query` keeps its single-substring matcher ([D-session-tool-list-scope](./session-manager-operations.md)).

**History search for global search** (`GET /api/history/search`, administrator). Every source gains `anchorSeq` (the message the per-message scorer picked inside the hit's range; a block hit's first original message, with `blockId`), `anchorTime` and `snippet` (`{ text, speaker }`, `speaker` being `user` for input a person wrote, `assistant` or `other`; at most 220 text elements around the first query token, reasoning and tool calls left out). `view=compact` (default `full`) drops `messages`, the earlier/later probes and image externalization, and adds the Session's `displayName`, `agent` and `archived` from the catalog. The full view is unchanged apart from the added fields. Model-facing recall items carry the same additive fields.

**Cancellation.** The route passes `RequestAborted` to `SearchVectorHistoryAsync`, then to `VectorRecall.SearchAsync`, the Archive reloads (`VectorRawWindow.Bounded` checks it per page) and `VectorService.SearchAsync`. In-process owners (`dbWorkers: false`) pass it to the embedding HTTP request and the search loop. A worker owner stops waiting at once and sends the child a `cancel` message for that request ID; the child cancels the request's token, which aborts its embedding request and search. A response for a request nobody waits for finds no pending entry and is dropped. An aborted request gets an empty response.

## Tests

- `SessionSearchTests`: ranking order across name positions, ID and alias, other fields and activity ties; every term required and the phrase bonus; archived below live; `matches` and `parentNames`; paging with `offset` and `total` on a real catalog.
- `VectorHistorySearchViewTests`: compact hits with `anchorSeq`, snippet, speaker and catalog names, the full view's anchor and window, `view` validation, `state: ready`; a client that leaves aborts the embedding request, with in-process and worker owners, and the owner keeps serving.
- `globalSearch.test.mjs`: the reference grammar, term marking, recents. `workbenchShortcuts.test.mjs`: Ctrl/Cmd+K and its exclusions, `terminalFocused`.
- `mainHostGlobalSearch.e2e.mjs` on a real Main with the continuous-history state seed: the field replaces the filter and the nav entry, recent Sessions and Ctrl+K, Enter, typing on the field, ranking with parent and Archived notes, arrow wrap, Enter before results, Esc focus return, references (missing, copied form, bare `msg#`), Conversation reveal of unloaded messages, readiness `off` and `starting`, on-request message search (compact view, no request before it), hits, Detailed reveal and its History tab fallback, the rail entry, and the zh-CN dark rendering. Message search results there come from a page-level stand-in; the route has the backend tests above. `mainHostScopedAccess.e2e.mjs` checks the routes' 403 and the absent palette for an identity.

## Measured latency

[2026-12-14] On a development container, Main in Debug, 3,000 cold Sessions in five Agents: the previous search (project every Session, then filter) took 200–250 ms per query in process; the ranked search 35–55 ms in process and 40–50 ms over HTTP (median; p90 up to about 70 ms). Ranking itself takes about 7 ms; the rest is reading and parsing the 3,000 catalog rows (about 30 ms). Message search with an instant local embedding peer over 12,000 indexed messages in 200 Sessions, hybrid search on: compact `limit=6` about 75 ms, `limit=20` about 195 ms; the full view adds 5–15%. A real embedding endpoint adds its own latency (150 ms of simulated embedding gave about 225 ms for `limit=6`). Real installations with larger indexes should be measured before changing the limits.

## Open Questions

- Phase 3 decides how the Search tab shows live Sessions above message results and how `B#` references open (the block's raw range versus its card in Detailed view).
