# Unit: WebUI Chat Loaded Rows

Files: packages/webui/src/components/useConversationPages.ts, packages/webui/src/components/useConversationDetails.ts, packages/webui/src/continuousHistory.ts, packages/webui/test/continuousHistory.test.mjs, packages/webui/test/chatLoadedRows.e2e.mjs
Secondary files: packages/webui/src/components/useChatConversationSync.ts, packages/webui/src/components/Chat.tsx, packages/webui/src/useConversationTurns.ts

History responsibility within [WebUI Chat](./webui-chat.md).

## Loaded rows

[2026-12-27, user decision] Conversation pages by complete [server display rows](./dotnet-webui-history-list.md), including a whole activity as one position even if it owns hundreds of sources. The browser requests 40 rows, shows an 80-row window and keeps another page on each side (about 160). Protect the reader and the 500px buffer, including the [downward scroll hold](./webui-chat-viewport.md#who-writes-the-scroll-position). Raw ACP pages in Detailed and Grouped keep their 100/200/400 limits.

- The next page is asked for three screens before the loaded rows end (at least 500px), in either direction, and only after the reader scrolls that way: one page per scroll input, none on opening. Safari's momentum covers 500px in under a tenth of a second and then waits at the edge, losing the rest of the swipe. The rows mounted around the view keep their 500px buffer. A page of folded work can be only 100 to 200px high. Beyond 500px from the edge, one scroll asks for at most two pages in a row that leave the edge within three screens; after that the 500px apply until the reader pauses or the edge is far again.
- The next outer page starts beyond a stable display key. An exact jump to a folded source uses the server's `target`; neither a hole nor a deleted source is inferred from the enclosing range. A page for the latest messages replaces the overlapping suffix by key. A detached window with a gap keeps its position and exposes the later-page button.
- `useConversationDetails` loads one disclosure independently. Its technical pages or plain steps stay in source order, without a second scroller. The initial response remeasures the card before painting, a failure keeps its retry in place, and closing releases the request and content.
- What needs more than the loaded rows doesn't take them from here: jumps load the pages around an unloaded message, Find over the whole Session asks the server, and the turn scrollbar has its own index. That index rereads its tail page every 100 messages, and after the next 100 when that fails. Earlier turns stay unless the new page doesn't reach back to them (`mergeTurnPages`); then they load again on request.

`chatLoadedRows.e2e.mjs` reads far up and back with commits and a reconnect in between, follows a long run, jumps to dropped rows, and holds, fails or overtakes pages at each of these points.

## Windowed ACP history

`windowedHistory` selects a seq-paged transcript in Detailed and Grouped. Conversation uses the same display-page protocol for local and ACP Sessions. Bootstrap accepts the recent tail and never requests its active prefix. Reconnect checks `latestMessageSeq` and the semantic rewrite version; missing rows beyond one page need only a fresh tail. A rewrite replaces membership, aborts old reads and invalidates turn previews. Rolling the server's active start alone leaves the reader and stream intact.

`pageChatHistory` and `extendChatHistory` bound the display cache ([loaded rows](#loaded-rows)). The independently reconciled live tail retains 200 rows and outstanding sends. A detached reader keeps the same rows while the tail advances. Both paging directions, around-seq navigation and return to latest use [continuous reads](./dotnet-webui-history-list.md); the latest allocated seq can exceed the last visible seq after deletion. `mainHostAcpHistory.e2e.mjs` exercises an old Session, all three views, search jumps, restart and deletion.
